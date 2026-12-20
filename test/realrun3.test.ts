/** Регресійні тести за третім прогоном на справжній колекції (324 файли). */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { emptyMetadata, fixHomoglyphs, sanitizeMetadata, stripGenreParenthetical, stripSeriesFromTitle } from "../src/extractors/common.ts";
import { canonicalizeAuthors } from "../src/organize/authorCanon.ts";
import { makeRecord } from "./helpers/records.ts";
import { isJunkAuthor, isJunkTitle, normalizePersonName } from "../src/utils/names.ts";
import { verifyBook } from "../src/verify/metadataValidator.ts";
import { makeAi, makeExtraction } from "./helpers/records.ts";


const thresholds = { high: 0.8, medium: 0.6 };

describe("Прогін 3: метадані", () => {
  it("латинські двійники в обидва боки", () => {
    assert.equal(fixHomoglyphs("Джон ле Kappe"), "Джон ле Карре");
    assert.equal(fixHomoglyphs("Вогнем i мечем. Том другий"), "Вогнем і мечем. Том другий");
    assert.equal(fixHomoglyphs("Аnаrсhу in the Ukr. Луганський щоденник"), "Anarchy in the Ukr. Луганський щоденник");
    assert.equal(fixHomoglyphs("Темна вежа III"), "Темна вежа III", "римські цифри не чіпаємо");
    assert.equal(fixHomoglyphs("Spare"), "Spare");
  });

  it("кілька авторів через крапку з комою", () => {
    const result = sanitizeMetadata({ ...emptyMetadata(), title: "Ніколи не йдіть на компроміс", authors: ["Кріс Восс;Тал Рез"] });
    assert.deepEqual(result.authors, ["Кріс Восс", "Тал Рез"]);
  });

  it("сміттєві автори й назви", () => {
    for (const name of ["Неизвестный автор", "Невідомо", "Пользователь"]) assert.ok(isJunkAuthor(name), name);
    assert.ok(isJunkTitle("zvijani-vitrom-1"));
    assert.ok(!isJunkTitle("1984"), "1984 — справжня назва");
    assert.ok(isJunkTitle("001"));
  });

  it("рік і «-0» в кінці назви", () => {
    assert.equal(stripGenreParenthetical("Тореадори з Васюківки (2004)"), "Тореадори з Васюківки");
    assert.equal(stripGenreParenthetical("Сім звичок надзвичайно ефективних людей -0"), "Сім звичок надзвичайно ефективних людей");
  });

  it("серія і номер книги в назві", () => {
    assert.equal(stripSeriesFromTitle("Колапс - Нові Темні віки - Книга 2", "Нові Темні віки"), "Колапс");
    assert.equal(stripSeriesFromTitle("Танцюй, танцюй, танцюй. Том 1", null), "Танцюй, танцюй, танцюй. Том 1");
  });

  it("автор у назві з іншим написанням (Ли / Лі)", () => {
    const result = sanitizeMetadata({ ...emptyMetadata(), title: "Гарпер Лі. Іди, вартового постав", authors: ["Гарпер Ли"] });
    assert.equal(result.title, "Іди, вартового постав");
  });

  it("прізвище автора на початку назви", () => {
    const result = sanitizeMetadata({ ...emptyMetadata(), title: "Кові - Сім звичок надзвичайно ефективних людей", authors: ["Стівен Р. Кові"] });
    assert.equal(result.title, "Сім звичок надзвичайно ефективних людей");
  });

  it("порядок імені та прізвища", () => {
    assert.equal(normalizePersonName("Лі Гарпер"), "Гарпер Лі");
    assert.equal(normalizePersonName("Ялом Ірвін"), "Ірвін Ялом");
    assert.equal(normalizePersonName("Клер Кассандра"), "Кассандра Клер");
    assert.equal(normalizePersonName("Лі Бардуґо"), "Лі Бардуґо");
    assert.equal(normalizePersonName("Фінн Е. Дж."), "Е. Дж. Фінн");
  });
});

describe("Прогін 3: перевірка", () => {
  it("назва «1984» від AI приймається", () => {
    const text = "Джордж Орвелл\n\n1984\n\nРоман\n\n" + "Був ясний холодний квітневий день, і годинники били тринадцяту. ".repeat(50);
    const v = verifyBook({
      filename: "orvell-dzhordzh-19842283.epub",
      extraction: makeExtraction("epub", { authors: ["Джордж Орвелл"] }, text),
      ai: makeAi({ authors: ["Джордж Орвелл"], title: "1984", evidence: { author: "Джордж Орвелл", title: "1984", series: null } }),
      catalog: null,
      thresholds,
    });
    assert.equal(v.book.title, "1984");
    assert.notEqual(v.level, "LOW");
  });

  it("назва великими літерами та рекламний підзаголовок", () => {
    const v = verifyBook({
      filename: "the_house_maid_is_watching.pdf",
      extraction: makeExtraction(
        "pdf",
        { title: "THE HOUSEMAID IS WATCHING: AN ABSOLUTELY GRIPPING PSYCHOLOGICAL THRILLER PACKED WITH TWISTS", authors: ["Freida McFadden"] },
        "Freida McFadden\nThe Housemaid Is Watching: An absolutely gripping psychological thriller packed with twists\n" + "text ".repeat(100),
      ),
      ai: null,
      catalog: null,
      thresholds,
    });
    assert.equal(v.book.title, "The Housemaid Is Watching");
  });

  it("транслітероване ім'я файлу підтверджує назву", () => {
    const text = "Маргарет Мітчелл\nЗвіяні вітром\nКНИГА 1\n" + "Скарлет О'Гара не була красунею. ".repeat(60);
    const v = verifyBook({
      filename: "Zviyani-Vitrom-tom-1.epub",
      extraction: makeExtraction("epub", {}, text),
      ai: makeAi({ authors: ["Маргарет Мітчелл"], title: "Звіяні вітром" }),
      catalog: null,
      thresholds,
    });
    assert.ok(v.sources.title.includes("filename"));
  });

  it("варіанти імені зводяться до одного: Роулінґ / Ролінґ, Светлана / Світлана", () => {
    const records = [
      makeRecord("/in/r1.epub", { authors: ["Джоан Кетлін Ролінґ"], title: "Гаррі Поттер 3" }),
      makeRecord("/in/r2.epub", { authors: ["Джоан Кетлін Ролінґ"], title: "Гаррі Поттер 5" }),
      makeRecord("/in/r3.epub", { authors: ["Джоан Роулінґ"], title: "Несподівана вакансія" }),
      makeRecord("/in/t1.epub", { authors: ["Светлана Талан"], title: "Коли ти поруч" }),
      makeRecord("/in/t2.epub", { authors: ["Світлана Талан"], title: "раКУРС" }),
    ];
    canonicalizeAuthors(records);
    assert.deepEqual(records.map((record) => record.verification?.book.authors[0]), [
      "Джоан Кетлін Ролінґ", "Джоан Кетлін Ролінґ", "Джоан Кетлін Ролінґ", "Світлана Талан", "Світлана Талан",
    ]);
  });
});

describe("Прогін 4: 363 файли", () => {
  it("видавничі серії не стають папками", async () => {
    const { cleanSeries } = await import("../src/extractors/common.ts");
    for (const series of ["Фантастика. Пригоди. Детектив", "Пригоди. Фантастика", "Перлини сучасної літератури", "Звезды мирового детектива",
      "Азбука-бестселлер", "Золотая классика", "Романы Стивена Кинга", "Брэдбери, Рэй. Повести, романы", "Проект TRUESTORY. Книжки, що надихають"]) {
      assert.equal(cleanSeries(series), null, series);
    }
    for (const series of ["Детектив Эрика Фостер", "Частный детектив Алексей Кисанов", "Темна вежа", "Ріццолі та Айлс"]) {
      assert.equal(cleanSeries(series), series, series);
    }
    assert.equal(cleanSeries("1Q84 [uk]"), "1Q84");
  });

  it("примітки про переклад, жанр і тире в назві", () => {
    assert.equal(stripGenreParenthetical("Діти капітана Гранта (др. перевод)"), "Діти капітана Гранта");
    assert.equal(stripGenreParenthetical("Искусство войны (в переводе академика Н. И. Конрада)"), "Искусство войны");
    assert.equal(stripGenreParenthetical("Контроль [Новое издание, дополненное и переработанное]"), "Контроль");
    assert.equal(stripGenreParenthetical("Усмішка: оповідання"), "Усмішка");
    assert.equal(stripGenreParenthetical("Зброя, мікроби і сталь -"), "Зброя, мікроби і сталь");
    assert.equal(stripGenreParenthetical("Пригоди Електроніка (квадрологія)"), "Пригоди Електроніка");
    assert.equal(stripGenreParenthetical("Над прірвою у житі (Ловець у житі)"), "Над прірвою у житі (Ловець у житі)");
  });

  it("назва-прізвище автора і «зіскановане зображення» відкидаються", () => {
    assert.equal(sanitizeMetadata({ ...emptyMetadata(), title: "Москалець", authors: ["Кость Москалець"] }).title, null);
    assert.ok(isJunkTitle("Зіскановане зображення"));
  });

  it("частина назви великими літерами", async () => {
    const { toTitleCasing } = await import("../src/verify/grounding.ts");
    assert.equal(toTitleCasing("ЕФЕКТ ЛЮЦИФЕРА. Чому хороші люди чинять зло"), "Ефект люцифера. Чому хороші люди чинять зло");
    assert.equal(toTitleCasing("S-T-I-K-S: Пепел"), "S-T-I-K-S: Пепел");
  });

  it("імена: псевдонім у дужках, три слова, нові відомі імена", () => {
    assert.equal(normalizePersonName("Андрій Сем’янків (med GOblin)"), "Андрій Сем’янків");
    assert.equal(normalizePersonName("Веллс Герберт Джордж"), "Герберт Джордж Веллс");
    assert.equal(normalizePersonName("Лапена Шарі"), "Шарі Лапена");
    assert.equal(normalizePersonName("Ферранте Елена"), "Елена Ферранте");
    assert.equal(normalizePersonName("Джордж Бернард Шоу"), "Джордж Бернард Шоу");
  });

  it("обрізане прізвище зводиться до повного", () => {
    const records = [
      makeRecord("/in/g1.fb2", { authors: ["Тесс Ґеррітсен"], title: "Хірург" }),
      makeRecord("/in/g2.fb2", { authors: ["Тесс Ґеррітсен"], title: "Грішна" }),
      makeRecord("/in/g3.fb2", { authors: ["Тесс Ґеррітсе"], title: "Двійник" }),
    ];
    canonicalizeAuthors(records);
    assert.equal(records[2]?.verification?.book.authors[0], "Тесс Ґеррітсен");
  });

  it("авторський знак з дефісом", async () => {
    const { stripAuthorMark } = await import("../src/extractors/imprint.ts");
    assert.equal(stripAuthorMark("О-74 Людина, яка померла двічі"), "Людина, яка померла двічі");
  });

  it("ZIP після HTTP-заголовків", async () => {
    const { httpPrefixedZipOffset } = await import("../src/extractors/zip.ts");
    const head = Buffer.concat([Buffer.from("h2 200\r\ncontent-type: application/octet-stream\r\n\r\n"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2])]);
    assert.equal(httpPrefixedZipOffset(head), head.length - 6);
    assert.equal(httpPrefixedZipOffset(Buffer.from([0x50, 0x4b, 0x03, 0x04])), null);
  });

  it("ім'я файлу без автора підтверджене титулом перемагає англійську назву від AI", () => {
    const text = "Ш А Р І Л А П Е Н А\nТут усі брешуть\nРоман\n" + "Нора стояла біля вікна і дивилася на дощ. ".repeat(60);
    const v = verifyBook({
      filename: "Тут усі брешуть.epub",
      extraction: makeExtraction("epub", {}, text),
      ai: makeAi({ authors: ["Shari Lapena"], title: "Everyone Here Is Lying" }),
      catalog: null,
      thresholds,
    });
    assert.equal(v.book.title, "Тут усі брешуть");
  });

  it("знак питання в імені папки", async () => {
    const { sanitizeSegment } = await import("../src/organize/fileOrganizer.ts");
    assert.equal(sanitizeSegment("Чому люди тупі? Психологія дурості"), "Чому люди тупі. Психологія дурості");
    assert.equal(sanitizeSegment("Хто ти?"), "Хто ти");
  });
});

describe("Прогін 4: доповнення", () => {
  it("ім'я, набране розрядкою", async () => {
    const { findNativeCounterpart } = await import("../src/verify/translation.ts");
    const found = findNativeCounterpart(["Shari Lapena"], "Ш А Р І Л А П Е Н А\nТут усі брешуть\nРоман", "cyrillic");
    assert.deepEqual(found?.authors, ["Шарі Лапена"]);
  });

  it("опис «Інтернат [Текст] : роман» дає чисту назву", async () => {
    const { parseImprint } = await import("../src/extractors/imprint.ts");
    const imprint = parseImprint([{ kind: "copyright", text: "Ж17 Інтернат [Текст] : роман / Сергій Жадан. — Чернівці : Меридіан Черновіц, 2017. — 336 с." }]);
    assert.equal(imprint?.title, "Інтернат");
  });

  it("знаки наголосу в імені", () => {
    assert.equal(normalizePersonName("Жу́ль Ґабріе́ль Ве́рн"), "Жуль Ґабріель Верн");
    assert.equal(normalizePersonName("Андрій Кокотюха"), "Андрій Кокотюха", "й не чіпаємо");
  });
});

describe("Прогін 5: PDF", () => {
  it("властивості PDF, підтверджені першою сторінкою, дають HIGH", () => {
    const text = "Іван Франко\nЗахар Беркут\nОбраз громадського життя Карпатської Русі в XIII віці\n" + "Ніч була темна. ".repeat(200);
    const v = verifyBook({
      filename: "franko-ivan-iakovych-zakhar-berkut645.pdf",
      extraction: makeExtraction("pdf", { title: "Захар Беркут", authors: ["Іван Франко"] }, text, {
        sections: [{ kind: "chapter", text }],
      }),
      ai: null,
      catalog: null,
      thresholds,
    });
    assert.equal(v.level, "HIGH");
  });

  it("латинський автор від AI замінюється кириличним з імені файлу", () => {
    const text = "Смертные машины\n" + "Город охотился. ".repeat(200);
    const v = verifyBook({
      filename: "Филип Рив_Смертные машины.pdf",
      extraction: makeExtraction("pdf", {}, text),
      ai: makeAi({ authors: ["Philip Reeve"], title: "Смертные машины" }),
      catalog: null,
      thresholds,
    });
    assert.deepEqual(v.book.authors, ["Филип Рив"]);
  });

  it("особистий документ не переміщується автоматично", () => {
    const text = "ВИТЯГ З РЕЄСТРУ ТЕРИТОРІАЛЬНОЇ ГРОМАДИ\nПрізвище Петренко Власне ім'я Іван\n" + "дані ".repeat(80);
    const v = verifyBook({
      filename: "Витяг_про_місце_проживання.pdf",
      extraction: makeExtraction("pdf", {}, text, { pdf: { pageCount: 1, pagesRead: 1, likelyScanned: false, ocrUsed: false } }),
      ai: makeAi({ authors: ["Іван Петренко"], title: "Витяг з реєстру територіальної громади" }),
      catalog: null,
      thresholds,
    });
    assert.equal(v.level, "LOW");
  });

  it("редакція, CamelCase і видання в назві", () => {
    assert.equal(normalizePersonName("За ред. В. Мороко"), "В. Мороко");
    assert.ok(isJunkTitle("CleanCodePrinciplesAndPatterns"));
    assert.equal(stripGenreParenthetical("Bootstrapping Microservices, Second Edition"), "Bootstrapping Microservices");
  });
});

describe("Прогін 5: доповнення", () => {
  it("перелік авторів перед назвою", () => {
    const r = sanitizeMetadata({ ...emptyMetadata(), title: "A. Pajankar, A. Joshi - Hands-on Machine Learning with Python", authors: ["Ashwin Pajankar", "Aditya Joshi"] });
    assert.equal(r.title, "Hands-on Machine Learning with Python");
  });
});

describe("Прогін 5: бібліотека", () => {
  it("нові книги йдуть до наявної папки автора в бібліотеці", () => {
    const records = [makeRecord("/in/s.pdf", { authors: ["Роберт Льюїс Стивенсон"], title: "Вересовий трунок" })];
    canonicalizeAuthors(records, ["Роберт Луїс Стівенсон", "Needs Review"]);
    assert.equal(records[0]?.verification?.book.authors[0], "Роберт Луїс Стівенсон");
  });

  it("О Генрі не перевертається", () => {
    assert.equal(normalizePersonName("О Генрі"), "О Генрі");
    assert.equal(normalizePersonName("Гарі Ромен"), "Ромен Гарі");
  });
});
