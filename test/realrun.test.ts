/** Регресійні тести за першим прогоном на справжній колекції (c:\Books\Inbox, 63 файли). */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { shouldAnalyze } from "../src/ai/ebookAnalyzer.ts";
import { cleanSeries, sanitizeMetadata, emptyMetadata } from "../src/extractors/common.ts";
import { parseImprint } from "../src/extractors/imprint.ts";
import { detectDuplicates } from "../src/dedupe/duplicateDetector.ts";
import { isJunkAuthor, isJunkTitle, normalizePersonName } from "../src/utils/names.ts";
import { fuzzyNameMatch, mainTitle } from "../src/verify/grounding.ts";
import { verifyBook } from "../src/verify/metadataValidator.ts";
import { makeAi, makeExtraction, makeRecord } from "./helpers/records.ts";


const thresholds = { high: 0.8, medium: 0.6 };
const filler = (s: string) => `${s} `.repeat(25);

describe("Імена авторів", () => {
  it("прізвище великими літерами на початку переноситься в кінець", () => {
    assert.equal(normalizePersonName("РЕДОНДО Долорес"), "Долорес Редондо");
    assert.equal(normalizePersonName("ВОВК Ярина"), "Ярина Вовк");
  });

  it("«Прізвище Ім'я» з відомим ім'ям", () => {
    assert.equal(normalizePersonName("Грін Роберт"), "Роберт Грін");
    assert.equal(normalizePersonName("Стокетт Кетрін"), "Кетрін Стокетт");
    assert.equal(normalizePersonName("Стівен Кінг"), "Стівен Кінг");
    assert.equal(normalizePersonName("Джордж Мартін"), "Джордж Мартін", "обидва слова — імена: порядок не змінюється");
  });

  it("злиплі ім'я й прізвище розділяються, «Мак-» прізвища — ні", () => {
    assert.equal(normalizePersonName("ЕндрюНейдерман"), "Ендрю Нейдерман");
    assert.equal(normalizePersonName("Кормак МакКарті"), "Кормак МакКарті");
  });

  it("службові значення не є авторами", () => {
    for (const junk of ["EditionSSS", "CamScanner", "Нормативна база 01", "Видавництво Віват", "Книжковий Клуб"]) {
      assert.ok(isJunkAuthor(junk), junk);
    }

    assert.ok(!isJunkAuthor("Ярина Вовк"));
    assert.ok(isJunkTitle("CamScanner 10-13-2021 12.45"));
  });

  it("автор, що збігається з назвою, відкидається; назва великими літерами нормалізується", () => {
    const meta = sanitizeMetadata({ ...emptyMetadata(), title: "МОЄ ЖИТТЯ ТА РОБОТА", authors: ["Генрі Форд"] });
    assert.equal(meta.title, "Моє життя та робота");

    const same = sanitizeMetadata({ ...emptyMetadata(), title: "Знання норм та їх застосування", authors: ["Знання норм та їх застосування"] });
    assert.deepEqual(same.authors, []);
  });

  it("транслітерація з англійської й ініціали", () => {
    assert.ok(fuzzyNameMatch("Philip K. Dick", "Філіп Кіндред Дік"));
    assert.ok(fuzzyNameMatch("Stacy Willingham", "Стейсі Віллінґем"));
    assert.ok(!fuzzyNameMatch("Lisa Taddeo", "Ліна Костенко"));
  });
});

describe("Серії", () => {
  it("видавничі серії не стають папками", () => {
    assert.equal(cleanSeries("Серія «Художня література»"), null);
    assert.equal(cleanSeries("#PROBusiness"), null);
    assert.equal(cleanSeries("Бібліотека світової класики"), null);
    assert.equal(cleanSeries("Міс Марпл"), "Міс Марпл");
    assert.equal(cleanSeries("Такеші Ковач"), "Такеші Ковач");
  });
});

describe("Бібліографічний опис", () => {
  it("автор і назва мовою видання з опису на звороті титулу", () => {
    const imprint = parseImprint([
      { kind: "copyright", text: "УДК 821.111(73)-31\nВіллінґем С.\nСвітло в темряві / Стейсі Віллінґем ; пер. з англ. Д. Березіної. — Х. : Віват, 2023. — 336 с." },
    ]);

    assert.deepEqual(imprint, { title: "Світло в темряві", authors: ["Стейсі Віллінґем"] });
  });

  it("рубрика «Прізвище І.» і підзаголовок прибираються", () => {
    const imprint = parseImprint([
      { kind: "copyright", text: "Лоулесс Д. Іди туди, де страшно : і отримаєш те, про що мрієш / Джим Лоулесс ; пер. з англ. — К. : Наш формат, 2020." },
    ]);

    assert.deepEqual(imprint, { title: "Іди туди, де страшно", authors: ["Джим Лоулесс"] });
  });

  it("авторський знак прибирається; опис оригінального видання ігнорується", () => {
    const advocate = parseImprint([
      { kind: "copyright", text: "Електронна версія створена за виданням:\nНейдерман Е.\nН45 Адвокат диявола : роман / Ендрю Нейдерман ; пер. з англ. М.\nПухлій. — Харків : КСД, 2019. — 288 с." },
    ]);
    assert.deepEqual(advocate, { title: "Адвокат диявола", authors: ["Ендрю Нейдерман"] });

    const before = parseImprint([{ kind: "copyright", text: "УДК 821.111-32\n0 54 Поки я не впала / Лорен Олівер ; пер. з англ. — К. : КМ-Букс, 2017." }]);
    assert.equal(before?.title, "Поки я не впала");

    const original = parseImprint([
      { kind: "copyright", text: "Серія «Художня література»\n\nПерекладено за виданням: Dunn S. The Arrangement : a novel / Sarah Dunn. — New York : Little, Brown and Company, 2017. — 368 p.\n\nПереклад з англійської Наталії Климчук" },
    ]);
    assert.equal(original, null);
  });

  it("опис без перекладача, з кількома авторами", () => {
    const imprint = parseImprint([{ kind: "copyright", text: "Пульт Ґвенді / Стівен Кінг, Річард Чізмар. — Х. : КСД, 2018." }]);
    assert.deepEqual(imprint?.authors, ["Стівен Кінг", "Річард Чізмар"]);
  });

  it("книга з описом визначається без AI; англійський оригінал від AI не перемагає", () => {
    const text = `ПРИХОВАНІ МАЛЮНКИ\nДжейсон Рекулак\n\nПерекладено за виданням: Rekulak J. Hidden Pictures : A Novel / Jason Rekulak\nПриховані малюнки / Джейсон Рекулак ; пер. з англ. О. Іванової. — Х. : Віват, 2023.\n\n${filler("Текст роману.")}`;
    const extraction = makeExtraction("pdf", {}, text, {
      sections: [
        { kind: "title-page", text: "ПРИХОВАНІ МАЛЮНКИ\nДжейсон Рекулак" },
        { kind: "copyright", text: "Перекладено за виданням: Rekulak J. Hidden Pictures : A Novel / Jason Rekulak\nПриховані малюнки / Джейсон Рекулак ; пер. з англ. О. Іванової. — Х. : Віват, 2023." },
      ],
    });
    extraction.imprint = parseImprint(extraction.sections);

    assert.equal(extraction.imprint?.title, "Приховані малюнки");
    assert.equal(shouldAnalyze(extraction).needed, false);

    const v = verifyBook({
      filename: "Приховані малюнки.pdf",
      extraction,
      ai: makeAi({ authors: ["Jason Rekulak"], title: "Hidden Pictures" }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Джейсон Рекулак"]);
    assert.equal(v.book.title, "Приховані малюнки");
    assert.notEqual(v.level, "LOW");
  });
});

describe("Назви від AI", () => {
  it("підзаголовок прибирається, якщо основна назва є в тексті", () => {
    assert.equal(mainTitle("Хочете про це поговорити? Нотатки психотерапевта"), "Хочете про це поговорити?");
    assert.equal(mainTitle("Іди туди, де страшно. І отримаєш те, про що мрієш"), "Іди туди, де страшно");
    assert.equal(mainTitle("Поїзд о 4.50 з Педдінгтона"), "Поїзд о 4.50 з Педдінгтона");

    const v = verifyBook({
      filename: "хочете-про-це-поговорити.pdf",
      extraction: makeExtraction("pdf", {}, `ЛОРІ ҐОТТЛІБ\nХОЧЕТЕ ПРО ЦЕ ПОГОВОРИТИ?\n${filler("Текст.")}`),
      ai: makeAi({ authors: ["Лорі Ґоттліб"], title: "Хочете про це поговорити? Нотатки психотерапевта в 58 сеансах" }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.book.title, "Хочете про це поговорити?");
    assert.notEqual(v.level, "LOW");
  });

  it("ім'я латиницею виправляється за цитатою з імені файлу (скан без тексту)", () => {
    const v = verifyBook({
      filename: "Людина_у_високому_замку_Філіп_Кіндред_Дік.pdf",
      extraction: makeExtraction("pdf", {}, ""),
      ai: makeAi({ authors: ["Philip K. Dick"], title: "Людина у високому замку", evidence: { author: "Філіп Кіндред Дік", title: "Людина у високому замку", series: null } }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Філіп Кіндред Дік"]);
  });
});

describe("Оригінал і переклад на титулі", () => {
  it("латинські автор і назва від AI замінюються кириличними з титулу", () => {
    const sections = [
      { kind: "title-page" as const, text: "THREE WOMEN\nLISA TADDEO" },
      { kind: "title-page" as const, text: "ХАРКІВ\n2022\nТРИ ЖІНКИ\nЛІЗА ТАДДЕО" },
    ];
    const v = verifyBook({
      filename: "Tri_jinki.pdf",
      extraction: makeExtraction("pdf", {}, `${sections.map((x) => x.text).join("\n")}\n${filler("Текст книги.")}`, { sections }),
      ai: makeAi({ authors: ["Lisa Taddeo"], title: "Three Women" }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Ліза Таддео"]);
    assert.equal(v.book.title, "Три жінки");
  });

  it("розірване набором ім'я не дає хибного збігу", () => {
    const sections = [{ kind: "title-page" as const, text: "Роман\nЗАГАДКОВА\nКІМНАТА\nДРЕ Д А СЕЙ МІТЧЕ ЛЛ\nХАРКІВ\n2022" }];
    const v = verifyBook({
      filename: "Загадкова_кімната.pdf",
      extraction: makeExtraction("pdf", {}, `${sections[0]?.text}\n${filler("Текст книги.")}`, { sections }),
      ai: makeAi({ authors: ["Dreda Say Mitchell"], title: "Spare Room" }),
      catalog: null,
      thresholds,
    });

    assert.notDeepEqual(v.book.authors, ["Д А Сей Мітче"]);
    assert.equal(v.level === "HIGH", false);
  });

  it("назва під ім'ям автора", () => {
    const sections = [{ kind: "copyright" as const, text: "THE ART OF SAYING NO\nDAMON ZAHARIADES\nДЕЙМОН ЗАХАРІАДІС\nМИСТЕЦТВО ГОВОРИТИ «НІ»\nПереклад з англійської" }];
    const v = verifyBook({
      filename: "мистецтво-говорити-ні.pdf",
      extraction: makeExtraction("pdf", { title: "Мистецтво говорити НІ" }, `${sections[0]?.text}\n${filler("Текст книги.")}`, { sections }),
      ai: makeAi({ authors: ["Damon Zahariades"], title: "The Art of Saying No" }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Деймон Захаріадіс"]);
    assert.equal(v.book.title, "Мистецтво говорити НІ");
  });
});

describe("Дублікати", () => {
  it("«Дракула» і «Граф Дракула» того самого автора — можливий дублікат", () => {
    const report = detectDuplicates([
      makeRecord("/in/a.epub", { authors: ["Брем Стокер"], title: "Граф Дракула" }),
      makeRecord("/in/b.epub", { authors: ["Брем Стокер"], title: "Дракула" }),
    ]);

    assert.equal(report.possible.length, 1);
  });
});
