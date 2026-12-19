import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { extractBook } from "../src/extractors/textExtractor.ts";
import { detectFormat } from "../src/scanner/formatDetector.ts";
import type { ReadOptions } from "../src/types.ts";
import { encodeLegacy, makeTempDir, removeDir, writeEpub, writeFb2, writePdf, writeZip, buildFb2 } from "./helpers/fixtures.ts";


const OPTIONS: ReadOptions = { maxChars: 6000, pdfMaxPages: 5, ocrEnabled: false, ocrLanguages: "eng", ocrMaxPages: 1 };

let dir: string;

before(async () => {
  dir = await makeTempDir();
});

after(() => removeDir(dir));

async function extract(name: string) {
  const file = path.join(dir, name);
  return extractBook(file, await detectFormat(file), OPTIONS);
}

describe("EPUB", () => {
  it("витягує метадані OPF: назву, авторів, мову, ISBN, видавця, рік, серію (calibre), обкладинку", async () => {
    await writeEpub(path.join(dir, "random-name-123.epub"), {
      title: "Тигролови",
      creators: [{ name: "Іван Багряний", role: "aut" }, { name: "John Smith", role: "trl" }],
      language: "uk",
      identifiers: ["urn:uuid:1234", "urn:isbn:978-966-03-4567-6"],
      publisher: "Фоліо",
      date: "2014-05-01",
      series: { name: "Сага про Вовків", index: 3, style: "calibre" },
      cover: true,
      chapters: [
        { id: "cover", html: "<img src='images/cover.jpg'/>" },
        { id: "title", html: "<h1>Іван Багряний</h1><h2>Тигролови</h2><p>Роман</p>" },
        { id: "copy", html: "<p>© Фоліо, 2014</p><p>ISBN 978-966-03-4567-6</p>" },
        { id: "ch1", html: `<h2>Розділ 1</h2><p>${"Експрес мчав на схід. ".repeat(40)}</p>` },
      ],
    });

    const result = await extract("random-name-123.epub");

    assert.equal(result.format, "epub");
    assert.equal(result.metadata.title, "Тигролови");
    assert.deepEqual(result.metadata.authors, ["Іван Багряний"]);
    assert.deepEqual(result.metadata.contributors.find((c) => c.role === "translator")?.name, "John Smith");
    assert.equal(result.metadata.language, "uk");
    assert.deepEqual(result.metadata.isbns, ["9789660345676"]);
    assert.equal(result.metadata.publisher, "Фоліо");
    assert.equal(result.metadata.year, 2014);
    assert.equal(result.metadata.series, "Сага про Вовків");
    assert.equal(result.metadata.seriesIndex, 3);
    assert.equal(result.metadata.cover?.href, "OEBPS/images/cover.jpg");
    assert.ok(result.sections.some((s) => s.kind === "title-page" && s.text.includes("Тигролови")));
    assert.ok(result.sections.some((s) => s.kind === "copyright"));
    assert.ok(result.text.includes("Експрес мчав"));
    assert.deepEqual(result.textIsbns, ["9789660345676"]);
    assert.equal(result.textQuality, "good");
  });

  it("підтримує серію EPUB3 і ролі через refines; кілька авторів", async () => {
    await writeEpub(path.join(dir, "epub3.epub"), {
      title: "Good Omens",
      creators: [{ name: "Terry Pratchett" }, { name: "Gaiman, Neil", role: "aut" }],
      series: { name: "Discworld", index: 2, style: "epub3" },
    });

    const result = await extract("epub3.epub");

    assert.deepEqual(result.metadata.authors, ["Terry Pratchett", "Neil Gaiman"]);
    assert.equal(result.metadata.series, "Discworld");
    assert.equal(result.metadata.seriesIndex, 2);
  });

  it("без метаданих повертає null/порожні значення, а не вигадані", async () => {
    await writeEpub(path.join(dir, "nometa.epub"), {
      title: null,
      chapters: [{ id: "c", html: "<p>Lorem ipsum dolor sit amet.</p>" }],
    });

    const result = await extract("nometa.epub");

    assert.equal(result.metadata.title, null);
    assert.deepEqual(result.metadata.authors, []);
    assert.equal(result.metadata.year, null);
  });

  it("знаходить OPF без container.xml і попереджає", async () => {
    await writeEpub(path.join(dir, "nocontainer.epub"), { title: "Fallback", omitContainer: true });
    const result = await extract("nocontainer.epub");

    assert.equal(result.metadata.title, "Fallback");
    assert.ok(result.warnings.some((w) => w.includes("container.xml")));
  });

  it("відсіює сміттєві метадані (Unknown, Untitled)", async () => {
    await writeEpub(path.join(dir, "junk.epub"), { title: "Untitled", creators: [{ name: "Unknown" }] });
    const result = await extract("junk.epub");

    assert.equal(result.metadata.title, null);
    assert.deepEqual(result.metadata.authors, []);
  });

  it("пошкоджений EPUB дає зрозумілу помилку", async () => {
    await writeZip(path.join(dir, "broken.epub"), { "META-INF/container.xml": "<container><rootfiles/></container>" });
    await assert.rejects(() => extract("broken.epub"), /OPF/);
  });
});

describe("FB2", () => {
  it("витягує title-info: авторів, перекладача, назву, жанр, мову, серію, видавничі дані", async () => {
    await writeFb2(path.join(dir, "book.fb2"), {
      authors: [{ first: "Ліна", last: "Костенко" }],
      translators: [{ first: "Іван", last: "Перекладач" }],
      title: "Записки українського самашедшого",
      genres: ["prose_contemporary"],
      lang: "uk",
      sequence: { name: "Хроніки Амбера", number: 1 },
      annotation: "Роман про сучасність.",
      publisher: "А-БА-БА-ГА-ЛА-МА-ГА",
      year: 2010,
      isbn: "978-966-7047-88-7",
      body: ["Перший абзац роману.", "Другий абзац."],
      documentAuthor: "Ripper",
    });

    const result = await extract("book.fb2");

    assert.equal(result.metadata.title, "Записки українського самашедшого");
    assert.deepEqual(result.metadata.authors, ["Ліна Костенко"]);
    assert.ok(!result.metadata.authors.includes("Ripper"), "document-info не є автором книги");
    assert.equal(result.metadata.contributors.find((c) => c.role === "translator")?.name, "Іван Перекладач");
    assert.deepEqual(result.metadata.genres, ["prose_contemporary"]);
    assert.equal(result.metadata.language, "uk");
    assert.equal(result.metadata.series, "Хроніки Амбера");
    assert.equal(result.metadata.seriesIndex, 1);
    assert.equal(result.metadata.publisher, "А-БА-БА-ГА-ЛА-МА-ГА");
    assert.equal(result.metadata.year, 2010);
    assert.deepEqual(result.metadata.isbns, ["9789667047887"]);
    assert.ok(result.text.includes("Перший абзац роману."));
  });

  it("читає FB2 у windows-1251 за XML-декларацією", async () => {
    await writeFb2(path.join(dir, "cp1251.fb2"), {
      authors: [{ first: "Михаил", last: "Булгаков" }],
      title: "Мастер и Маргарита",
      lang: "ru",
      encoding: "windows-1251",
      body: ["Однажды весною, в час небывало жаркого заката."],
    });

    const result = await extract("cp1251.fb2");

    assert.equal(result.metadata.title, "Мастер и Маргарита");
    assert.deepEqual(result.metadata.authors, ["Михаил Булгаков"]);
    assert.equal(result.encoding, "windows-1251");
  });

  it("кілька авторів і псевдонім (nickname)", async () => {
    await writeFb2(path.join(dir, "multi.fb2"), {
      authors: [{ first: "Аркадий", last: "Стругацкий" }, { first: "Борис", last: "Стругацкий" }, { nickname: "Макс Фрай" }],
      title: "Тест",
    });

    const result = await extract("multi.fb2");
    assert.deepEqual(result.metadata.authors, ["Аркадий Стругацкий", "Борис Стругацкий", "Макс Фрай"]);
  });

  it("читає .fb2.zip і не завантажує бінарні дані повністю", async () => {
    await writeZip(path.join(dir, "packed.fb2.zip"), {
      "packed.fb2": buildFb2({ authors: [{ first: "Jane", last: "Austen" }], title: "Emma", binarySize: 3 * 1024 * 1024 }),
    });

    const result = await extract("packed.fb2.zip");
    assert.equal(result.metadata.title, "Emma");
    assert.deepEqual(result.metadata.authors, ["Jane Austen"]);
  });

  it("пошкоджений XML опису — запасний розбір", async () => {
    const xml = buildFb2({ authors: [{ first: "Леся", last: "Українка" }], title: "Лісова пісня" }).replace("</genre>", "</genre><broken attr=>");
    await fs.writeFile(path.join(dir, "broken.fb2"), xml);

    const result = await extract("broken.fb2");

    assert.equal(result.metadata.title, "Лісова пісня");
    assert.deepEqual(result.metadata.authors, ["Леся Українка"]);
    assert.ok(result.warnings.some((w) => w.includes("запасн")));
  });

  it("не розкриває DOCTYPE-сутності (захист від XXE)", async () => {
    const xml = buildFb2({ title: "&xxe;" }).replace("<FictionBook", "<!DOCTYPE x [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]>\n<FictionBook");
    await fs.writeFile(path.join(dir, "xxe.fb2"), xml);

    const result = await extract("xxe.fb2");
    assert.ok(!result.metadata.title?.includes("root"));
  });
});

describe("PDF", () => {
  it("витягує властивості документа й текст перших сторінок", async () => {
    await writePdf(path.join(dir, "scan001.pdf"), {
      info: { Title: "Кобзар", Author: "Тарас Шевченко", CreationDate: "D:20190101000000" },
      pages: [
        ["KOBZAR", "Taras Shevchenko"],
        ["Copyright 2019 Some Publisher", "ISBN 978-0-306-40615-7"],
        Array.from({ length: 30 }, (_, i) => `Line ${i} of the first chapter with enough words to be meaningful.`),
      ],
    });

    const result = await extract("scan001.pdf");

    assert.equal(result.metadata.title, "Кобзар");
    assert.deepEqual(result.metadata.authors, ["Тарас Шевченко"]);
    assert.equal(result.metadata.year, null, "CreationDate — дата файлу, не рік видання");
    assert.equal(result.pdf?.pageCount, 3);
    assert.equal(result.pdf?.likelyScanned, false);
    assert.ok(result.text.includes("KOBZAR"));
    assert.deepEqual(result.textIsbns, ["9780306406157"]);
    assert.ok(result.sections.some((s) => s.kind === "copyright"));
    assert.equal(result.textQuality, "good");
  });

  it("сміттєві властивості (Microsoft Word - …, Administrator) відкидаються", async () => {
    await writePdf(path.join(dir, "word.pdf"), {
      info: { Title: "Microsoft Word - draft3.docx", Author: "Administrator" },
      pages: [["Some text"]],
    });

    const result = await extract("word.pdf");
    assert.equal(result.metadata.title, null);
    assert.deepEqual(result.metadata.authors, []);
  });

  it("скан без текстового шару: позначається, порожній текст не вважається валідним", async () => {
    await writePdf(path.join(dir, "scanned.pdf"), { pages: [[], [], []] });

    const result = await extract("scanned.pdf");

    assert.equal(result.pdf?.likelyScanned, true);
    assert.equal(result.pdf?.ocrUsed, false);
    assert.equal(result.textQuality, "empty");
    assert.ok(result.warnings.some((w) => w.includes("скан")));
  });

  it("пошкоджений PDF дає помилку, а не порожній результат", async () => {
    await fs.writeFile(path.join(dir, "corrupt.pdf"), "%PDF-1.4\nthis is not really a pdf\n");
    await assert.rejects(() => extract("corrupt.pdf"));
  });
});

describe("TXT", () => {
  it("UTF-8 з BOM, нормалізація CRLF", async () => {
    await fs.writeFile(path.join(dir, "bom.txt"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Іван Франко\r\nЗахар Беркут\r\n\r\nТекст повісті.")]));
    const result = await extract("bom.txt");

    assert.equal(result.encoding, "utf-8");
    assert.ok(result.text.startsWith("Іван Франко\nЗахар Беркут"));
    assert.ok(!result.text.includes("\r"));
  });

  it("заголовок Project Gutenberg дає метадані", async () => {
    await fs.writeFile(
      path.join(dir, "pg1342.txt"),
      "The Project Gutenberg eBook of Pride and Prejudice\n\nTitle: Pride and Prejudice\n\nAuthor: Jane Austen\n\nLanguage: English\n\n*** START OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***\n\nChapter 1\n\nIt is a truth universally acknowledged...",
    );

    const result = await extract("pg1342.txt");

    assert.equal(result.metadata.title, "Pride and Prejudice");
    assert.deepEqual(result.metadata.authors, ["Jane Austen"]);
    assert.equal(result.metadata.language, "en");
    assert.deepEqual(result.metadataSources, ["txt-header"]);
  });

  it("великий файл читається лише частково", async () => {
    await fs.writeFile(path.join(dir, "big.txt"), "Заголовок\n\n" + "Дуже довгий текст. ".repeat(500000));
    const result = await extract("big.txt");

    assert.ok(result.text.length <= OPTIONS.maxChars);
  });

  it("UTF-16 LE без BOM", async () => {
    await fs.writeFile(path.join(dir, "utf16.txt"), Buffer.from("Hello world, це текст у UTF-16.", "utf16le"));
    const result = await extract("utf16.txt");

    assert.equal(result.encoding, "utf-16le");
    assert.ok(result.text.includes("це текст"));
  });

  it("кодування визначаються для різних мов", async () => {
    const samples: Array<[string, string, string]> = [
      ["uk-1251.txt", "windows-1251", "Тіні забутих предків. Іван був дев'ятнадцятою дитиною в гуцульській родині Палійчуків. Їжа, ґанок, європейський."],
      ["ru-koi8.txt", "koi8-u", "Мастер и Маргарита. Однажды весною, в час небывало жаркого заката, в Москве, на Патриарших прудах, появились два гражданина."],
      ["ru-866.txt", "ibm866", "Война и мир. Ну что, князь, Генуя и Лукка стали не больше как поместья фамилии Бонапарте. Нет, я вас предупреждаю."],
      ["pl-1250.txt", "windows-1250", "Pan Tadeusz. Litwo! Ojczyzno moja! ty jesteś jak zdrowie. Ile cię trzeba cenić, ten tylko się dowie, kto cię stracił. Źdźbło, żółć, śląski."],
    ];

    for (const [name, encoding, text] of samples) {
      await fs.writeFile(path.join(dir, name), encodeLegacy(text, encoding));
      const result = await extract(name);

      assert.equal(result.encoding, encoding, `${name}: очікувалось ${encoding}, отримано ${result.encoding}`);
      assert.ok(result.text.includes(text.slice(0, 20)), `${name}: текст декодовано неправильно: ${result.text.slice(0, 40)}`);
    }
  });
});

describe("Пошкоджені файли", () => {
  it("файл невідомого формату дає ExtractionError", async () => {
    await fs.writeFile(path.join(dir, "garbage.epub"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00]));
    await assert.rejects(() => extract("garbage.epub"), /Непідтримуваний або пошкоджений/);
  });
});
