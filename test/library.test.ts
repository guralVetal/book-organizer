/** Регресійні тести за другим прогоном (203 файли): узгодженість бібліотеки, ім'я файлу, дублікати. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { detectDuplicates } from "../src/dedupe/duplicateDetector.ts";
import { emptyMetadata, fixHomoglyphs, sanitizeMetadata, stripAuthorFromTitle } from "../src/extractors/common.ts";
import { canonicalizeAuthors, dropConflictingSeriesIndexes, dropPatronymic } from "../src/organize/authorCanon.ts";
import { normalizePersonName } from "../src/utils/names.ts";
import { parseFilenameHint } from "../src/verify/filenameHint.ts";
import { verifyBook } from "../src/verify/metadataValidator.ts";
import { makeAi, makeExtraction, makeRecord } from "./helpers/records.ts";


const thresholds = { high: 0.8, medium: 0.6 };
const filler = (s: string) => `${s} `.repeat(25);

describe("Ім'я файлу як підказка", () => {
  it("розбирає зрозумілі форми й ігнорує слаги", () => {
    assert.deepEqual(parseFilenameHint("Долорес Редондо - Диригент.pdf"), { authors: ["Долорес Редондо"], title: "Диригент" });
    assert.deepEqual(parseFilenameHint("Ілюзія безпеки - Румаан Алам.pdf"), { authors: ["Румаан Алам"], title: "Ілюзія безпеки" });
    assert.deepEqual(parseFilenameHint("Дреда_Сей_Мітчелл Загадкова_кімната.pdf"), { authors: ["Дреда Сей Мітчелл"], title: "Загадкова кімната" });
    assert.deepEqual(parseFilenameHint("Іларіон Павлюк Танець недоумка.pdf"), { authors: ["Іларіон Павлюк"], title: "Танець недоумка" });
    assert.deepEqual(parseFilenameHint("Олена Армас Ispanskii-liubovnii-obman.epub"), { authors: ["Олена Армас"], title: null });
    assert.equal(parseFilenameHint("Drakula-Briem-Stokier.epub"), null);
    assert.equal(parseFilenameHint("Граф Дракула.epub"), null);
  });

  it("перейменований скан: модель погоджується з іменем файлу — книга визначається", () => {
    const v = verifyBook({
      filename: "Трейсі Вульф Опір.pdf",
      extraction: makeExtraction("pdf", {}, ""),
      ai: makeAi({ authors: ["Трейсі Вульф"], title: "Опір" }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Трейсі Вульф"]);
    assert.equal(v.book.title, "Опір");
    assert.notEqual(v.level, "LOW");
  });

  it("одне лише ім'я файлу не дає впевненої ідентифікації", () => {
    const v = verifyBook({ filename: "Трейсі Вульф Опір.pdf", extraction: makeExtraction("pdf", {}, ""), ai: null, catalog: null, thresholds });
    assert.equal(v.level, "LOW");
  });
});

describe("Один автор — одна папка", () => {
  it("по батькові, скорочене ім'я, Г/Х, И/І, порядок слів", () => {
    assert.equal(dropPatronymic("Максим Іванович Кідрук"), "Максим Кідрук");
    assert.equal(dropPatronymic("Джон Роберт Фаулз"), "Джон Роберт Фаулз");

    const records = [
      ...["Макс Кідрук", "Макс Кідрук", "Макс Кідрук", "Максим Кідрук", "Максим Іванович Кідрук", "Макс Кидрук"].map((author, i) =>
        makeRecord(`/in/k${i}.epub`, { authors: [author], title: `Книга ${i}` }),
      ),
      makeRecord("/in/h1.epub", { authors: ["Томас Харріс"], title: "Мовчання ягнят" }),
      makeRecord("/in/h2.epub", { authors: ["Томас Гарріс"], title: "Ганнібал" }),
      makeRecord("/in/h3.epub", { authors: ["Томас Гарріс"], title: "Сходження Ганнібала" }),
      makeRecord("/in/p1.epub", { authors: ["Гоукінз Пола"], title: "Дівчина у потягу" }),
      makeRecord("/in/p2.epub", { authors: ["Пола Гоукінз"], title: "Глибоко під водою" }),
      makeRecord("/in/s1.epub", { authors: ["Стівен Кінг"], title: "Воно" }),
      makeRecord("/in/s2.epub", { authors: ["Стівен Гокінґ"], title: "Коротка історія часу" }),
      makeRecord("/in/s3.epub", { authors: ["Люсі Гокінґ"], title: "Джордж" }),
    ];

    canonicalizeAuthors(records);
    const authors = records.map((record) => record.verification?.book.authors[0]);

    assert.deepEqual(new Set(authors.slice(0, 6)), new Set(["Макс Кідрук"]));
    assert.deepEqual(new Set(authors.slice(6, 9)), new Set(["Томас Гарріс"]));
    assert.deepEqual(new Set(authors.slice(9, 11)), new Set(["Пола Гоукінз"]));
    assert.deepEqual(authors.slice(11), ["Стівен Кінг", "Стівен Гокінґ", "Люсі Гокінґ"]);
  });

  it("однаковий номер серії в різних книгах прибирається", () => {
    const records = [
      makeRecord("/in/a.epub", { authors: ["Агата Крісті"], title: "Гра дзеркал", series: "Міс Марпл", seriesIndex: 1 }),
      makeRecord("/in/b.epub", { authors: ["Агата Крісті"], title: "Поїзд о 4.50", series: "Міс Марпл", seriesIndex: 1 }),
      makeRecord("/in/c.epub", { authors: ["Роберт Джордан"], title: "Око світу", series: "Колесо часу", seriesIndex: 1 }),
    ];

    assert.equal(dropConflictingSeriesIndexes(records), 2);
    assert.equal(records[0]?.verification?.book.seriesIndex, null);
    assert.equal(records[0]?.verification?.book.series, "Міс Марпл");
    assert.equal(records[2]?.verification?.book.seriesIndex, 1);
  });
});

describe("Чистка значень", () => {
  it("латинські двійники, прізвище в назві, жанр в імені автора", () => {
    assert.equal(fixHomoglyphs("Xронос"), "Хронос");
    assert.equal(fixHomoglyphs("Homo Deus"), "Homo Deus");
    assert.equal(stripAuthorFromTitle("Делілло Дон. Зеро К", ["Дон Делілло"]), "Зеро К");
    assert.equal(stripAuthorFromTitle("Хімія смерті. Перше розслідування", ["Саймон Бекетт"]), "Хімія смерті. Перше розслідування");

    const meta = sanitizeMetadata({ ...emptyMetadata(), title: "Фейбер Мішель. Книга дивних нових речей", authors: ["Мішель Фейбер"] });
    assert.equal(meta.title, "Книга дивних нових речей");
    assert.deepEqual(sanitizeMetadata({ ...emptyMetadata(), title: "Fata morgana", authors: ["Коцюбинський Проза"] }).authors, ["Коцюбинський"]);
    assert.equal(normalizePersonName("Гоукінз Пола"), "Пола Гоукінз");
  });

  it("прізвище доповнюється ім'ям з тексту; латинське ім'я — написанням з книги", () => {
    const kotsiubynskyi = verifyBook({
      filename: "Fata_morgana.epub",
      extraction: makeExtraction("epub", { title: "Fata morgana", authors: ["Коцюбинський"] }, `Fata morgana\nКоцюбинський Михайло\n${filler("Текст повісті.")}`),
      ai: null,
      catalog: null,
      thresholds,
    });
    assert.deepEqual(kotsiubynskyi.book.authors, ["Михайло Коцюбинський"]);

    // Псевдонім з одного слова: ім'я персонажа далі в тексті не чіпаємо.
    const stendhal = verifyBook({
      filename: "Chiervonie-i-chornie-Stiendal.epub",
      extraction: makeExtraction("epub", { title: "Червоне і чорне", authors: ["Стендаль"] }, `Стендаль\nЧЕРВОНЕ І ЧОРНЕ\n${"Текст роману. ".repeat(200)}\nФредерік Стендаль сказав би інакше.`),
      ai: null,
      catalog: null,
      thresholds,
    });
    assert.deepEqual(stendhal.book.authors, ["Стендаль"]);

    const hesse = verifyBook({
      filename: "Gesse_Gra-v-biser.epub",
      extraction: makeExtraction("epub", { title: "Гра в бісер", authors: ["Hermann Hesse"] }, `Герман Гессе\nГра в бісер\n${filler("Текст роману.")}`, {
        sections: [{ kind: "title-page", text: "Герман Гессе\nГра в бісер" }],
      }),
      ai: null,
      catalog: null,
      thresholds,
    });
    assert.deepEqual(hesse.book.authors, ["Герман Гессе"]);
  });
});

describe("Назви", () => {
  it("описові дужки й ім'я автора перед назвою від AI прибираються", () => {
    const dorogoyu = verifyBook({
      filename: "Dorogoyu-cinoyu.epub",
      extraction: makeExtraction("epub", { title: "Дорогою ціною (збірка оповідань)", authors: ["Михайло Коцюбинський"] }, `Михайло Коцюбинський\nДОРОГОЮ ЦІНОЮ\n${filler("Текст.")}`),
      ai: makeAi({ authors: ["Михайло Коцюбинський"], title: "Дорогою ціною" }),
      catalog: null,
      thresholds,
    });
    assert.equal(dorogoyu.book.title, "Дорогою ціною");
    assert.deepEqual(dorogoyu.conflicts, []);

    const karma = verifyBook({
      filename: "Карма Браун рецепт ідеальної дружини.pdf",
      extraction: makeExtraction("pdf", {}, ""),
      ai: makeAi({ authors: ["Карма Браун"], title: "Карма Браун: Рецепт ідеальної дружини" }),
      catalog: null,
      thresholds,
    });
    assert.equal(karma.book.title, "Рецепт ідеальної дружини");
  });
});

describe("Можливі дублікати", () => {
  const book = (path: string, title: string, text?: string) => {
    const record = makeRecord(path, { authors: ["Айзек Азімов"], title });
    if (text && record.extraction) record.extraction.sections = [{ kind: "chapter", text }];
    return record;
  };

  it("продовження й частини циклу — не дублікати", () => {
    const report = detectDuplicates([
      book("/in/1.epub", "Атлант розправив плечі. Частина перша"),
      book("/in/2.epub", "Атлант розправив плечі. Частина друга"),
      book("/in/3.epub", "Фундація"),
      book("/in/4.epub", "Друга фундація"),
      book("/in/5.epub", "Ерагон. Брізінгр"),
      book("/in/6.epub", "Ерагон. Спадок"),
      book("/in/7.epub", "Ґудзик"),
      book("/in/8.epub", "Ґудзик-2. Десять років по тому"),
    ]);

    assert.deepEqual(report.possible, []);
  });

  it("текст вирішує: «Фундація» / «Фундація та Імперія» різні, «Дракула» / «Граф Дракула» — однаковий текст", () => {
    const words = (seed: string) => Array.from({ length: 120 }, (_, i) => `${seed}${(i * 7919) % 1000}`).join(" ");
    const report = detectDuplicates([
      book("/in/a.epub", "Фундація", words("слово")),
      book("/in/b.epub", "Фундація та Імперія", words("інше")),
      book("/in/c.epub", "Граф Дракула", words("дракула")),
      book("/in/d.epub", "Дракула", words("дракула")),
    ]);

    assert.equal(report.possible.length, 1);
    assert.match(report.possible[0]?.reason ?? "", /Дракула/);
  });
});
