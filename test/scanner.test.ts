import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { scanDirectory } from "../src/scanner/ebookScanner.ts";
import { detectFormat } from "../src/scanner/formatDetector.ts";
import { buildFb2, makeTempDir, removeDir, writeEpub, writePdf, writeZip } from "./helpers/fixtures.ts";


describe("formatDetector", () => {
  let dir: string;

  before(async () => {
    dir = await makeTempDir();
  });

  after(() => removeDir(dir));

  it("розпізнає EPUB, FB2, PDF і TXT за вмістом", async () => {
    await writeEpub(path.join(dir, "a.epub"), { title: "A" });
    await fs.writeFile(path.join(dir, "b.fb2"), buildFb2({ title: "B" }));
    await writePdf(path.join(dir, "c.pdf"), { pages: [["Hello"]] });
    await fs.writeFile(path.join(dir, "d.txt"), "Просто текст\nу два рядки");

    assert.equal((await detectFormat(path.join(dir, "a.epub"))).format, "epub");
    assert.equal((await detectFormat(path.join(dir, "b.fb2"))).format, "fb2");
    assert.equal((await detectFormat(path.join(dir, "c.pdf"))).format, "pdf");
    assert.equal((await detectFormat(path.join(dir, "d.txt"))).format, "txt");
  });

  it("не покладається на розширення: EPUB з розширенням .pdf", async () => {
    await writeEpub(path.join(dir, "wrong.pdf"), { title: "Wrong" });
    const detection = await detectFormat(path.join(dir, "wrong.pdf"));

    assert.equal(detection.format, "epub");
    assert.equal(detection.extensionMismatch, true);
  });

  it("розпізнає запакований FB2 (.fb2.zip)", async () => {
    await writeZip(path.join(dir, "book.fb2.zip"), { "book.fb2": buildFb2({ title: "Z" }) });
    const detection = await detectFormat(path.join(dir, "book.fb2.zip"));

    assert.equal(detection.format, "fb2");
    assert.equal(detection.zipped, true);
  });

  it("коректно обробляє порожні, двійкові й пошкоджені файли", async () => {
    await fs.writeFile(path.join(dir, "empty.epub"), "");
    await fs.writeFile(path.join(dir, "binary.txt"), Buffer.from([0, 1, 2, 3, 0, 255, 0]));
    await fs.writeFile(path.join(dir, "broken.epub"), Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(100, 7)]));

    const empty = await detectFormat(path.join(dir, "empty.epub"));
    const binary = await detectFormat(path.join(dir, "binary.txt"));
    const broken = await detectFormat(path.join(dir, "broken.epub"));

    assert.equal(empty.format, null);
    assert.match(empty.reason, /Порожній/);
    assert.equal(binary.format, null);
    assert.equal(broken.format, null);
    assert.match(broken.reason, /ZIP/);
  });

  it("неіснуючий файл не кидає виняток", async () => {
    const detection = await detectFormat(path.join(dir, "missing.pdf"));
    assert.equal(detection.format, null);
  });
});

describe("ebookScanner", () => {
  let dir: string;

  before(async () => {
    dir = await makeTempDir();
    await fs.mkdir(path.join(dir, "sub", "deep"), { recursive: true });
    await fs.mkdir(path.join(dir, "node_modules"));
    await fs.mkdir(path.join(dir, "Library"));
    await fs.writeFile(path.join(dir, "one.txt"), "same content");
    await fs.writeFile(path.join(dir, "sub", "copy.TXT"), "same content");
    await fs.writeFile(path.join(dir, "sub", "deep", "other.txt"), "other content");
    await fs.writeFile(path.join(dir, "sub", "image.jpg"), "jpg");
    await fs.writeFile(path.join(dir, "node_modules", "skip.txt"), "skip");
    await fs.writeFile(path.join(dir, "Library", "organized.txt"), "skip");
    await writePdf(path.join(dir, "doc.pdf"), { pages: [["x"]] });
  });

  after(() => removeDir(dir));

  it("рекурсивно знаходить підтримувані файли й ігнорує інші", async () => {
    const result = await scanDirectory(dir, {
      formats: ["epub", "fb2", "pdf", "txt"],
      excludedDirs: ["node_modules"],
      excludedPaths: [path.join(dir, "Library")],
    });

    const names = result.files.map((file) => file.filename).sort();
    assert.deepEqual(names, ["copy.TXT", "doc.pdf", "one.txt", "other.txt"]);
    assert.equal(result.ignored, 1);
    assert.equal(result.errors.length, 0);
    assert.ok(result.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)));
  });

  it("знаходить однакові файли за SHA-256", async () => {
    const result = await scanDirectory(dir, { formats: ["txt"], excludedDirs: ["node_modules", "Library"] });

    assert.equal(result.identicalGroups.length, 1);
    assert.deepEqual(result.identicalGroups[0]?.map((file) => file.filename).sort(), ["copy.TXT", "one.txt"]);
  });

  it("фільтрує за форматом і повторно використовує відомі хеші", async () => {
    const result = await scanDirectory(dir, {
      formats: ["pdf"],
      excludedDirs: [],
      knownHash: () => "f".repeat(64),
    });

    assert.deepEqual(result.files.map((file) => file.filename), ["doc.pdf"]);
    assert.equal(result.hashesReused, 1);
    assert.equal(result.files[0]?.sha256, "f".repeat(64));
  });
});

describe("Пошкоджені файли", () => {
  it("файл, заповнений одним байтом, не вважається текстом", async () => {
    const { detectFormat } = await import("../src/scanner/formatDetector.ts");
    const fsp = await import("node:fs/promises");
    const os = await import("node:os");
    const pathMod = await import("node:path");
    const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "tbo-ff-"));
    const file = pathMod.join(dir, "broken.epub");
    await fsp.writeFile(file, Buffer.alloc(4096, 0xff));

    const detection = await detectFormat(file);
    assert.equal(detection.format, null);
    assert.match(detection.reason, /0xFF/);
    await fsp.rm(dir, { recursive: true, force: true });
  });
});
