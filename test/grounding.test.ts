/** Регресійні тести на основі реальних відповідей qwen3.8-4b-distill. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { validateAiResponse } from "../src/ai/aiSchema.ts";
import { compareKey } from "../src/utils/text.ts";
import { applyCasing, fuzzyTokenMatch, groundingContext, groundValue, volumeFromText } from "../src/verify/grounding.ts";
import { verifyBook } from "../src/verify/metadataValidator.ts";
import { makeAi, makeExtraction } from "./helpers/records.ts";


const thresholds = { high: 0.8, medium: 0.6 };
const filler = (s: string) => `${s} `.repeat(25);

describe("Звірка значень AI з текстом", () => {
  it("транслітерація й закінчення", () => {
    assert.ok(fuzzyTokenMatch("Kostenko", "костенко"));
    assert.ok(fuzzyTokenMatch("Стругацький", "Стругацькі"));
    assert.ok(fuzzyTokenMatch("Франка", "Франко"));
    assert.ok(!fuzzyTokenMatch("Толстой", "Костенко"));
  });

  it("перенесення регістру", () => {
    assert.equal(applyCasing("Lina Kostenko", "ЛІНА КОСТЕНКО"), "Ліна Костенко");
    assert.equal(applyCasing("Закхар Беркут", "ЗАХАР БЕРКУТ"), "Захар Беркут");
    assert.equal(applyCasing("Пікнік на Узбіччі", "ПІКНІК НА УЗБІЧЧІ"), "Пікнік на Узбіччі");
  });

  it("латинська транслітерація виправляється за точною цитатою", () => {
    const context = groundingContext(compareKey("ЛІНА КОСТЕНКО МАРУСЯ ЧУРАЙ Історичний роман"));

    assert.deepEqual(groundValue("Lina Kostenko", "ЛІНА КОСТЕНКО", context, true), { value: "Ліна Костенко", level: "corrected" });
    assert.deepEqual(groundValue("Marusia Churai", "\"МАРУСЯ ЧУРАЙ\"", context, false), { value: "Маруся Чурай", level: "corrected" });
  });

  it("опечатка моделі виправляється за цитатою; вигадана цитата не допомагає", () => {
    const context = groundingContext(compareKey("Іван Франко ЗАХАР БЕРКУТ Образ громадського життя"));

    assert.equal(groundValue("Закхар Беркут", "ЗАХАР БЕРКУТ", context, false).value, "Захар Беркут");
    assert.equal(groundValue("Володимир Котсубинський", "відомий початок твору Володимира Котсубинського", context, true).level, "none");
  });

  it("перекладена моделлю назва замінюється дослівною цитатою з тексту", () => {
    const context = groundingContext(compareKey("Аркадій та Борис Стругацькі ПІКНІК НА УЗБІЧЧІ Переклад з російської"));
    const result = groundValue("The Picnic on the Periphery", "ПІКНІК НА УЗБІЧЧІ", context, false);

    assert.deepEqual(result, { value: "Пікнік на узбіччі", level: "fuzzy" });
    assert.equal(groundValue("Roadside Picnic", "Цитата, якої немає в тексті", context, false).level, "none");
  });

  it("номер тому з цитати", () => {
    assert.equal(volumeFromText("Saga o Wiedźminie. Tom 1"), 1);
    assert.equal(volumeFromText("Книга II"), 2);
    assert.equal(volumeFromText("Discworld"), null);
  });

  it("лапки довкола цитат прибираються; заголовок розділу не є назвою", () => {
    const result = validateAiResponse({ authors: [], title: "Розділ 1", evidence: { author: null, title: "\"Розділ 1\"", series: null }, confidence: 0.5 });

    assert.equal(result.title, null);
    assert.equal(result.evidence.title, "Розділ 1");
  });
});

describe("Сценарії зі справжнього прогону", () => {
  it("scan_77.txt: «Lina Kostenko / Marusia Churai» → «Ліна Костенко / Маруся Чурай», не LOW", () => {
    const v = verifyBook({
      filename: "scan_77.txt",
      extraction: makeExtraction("txt", {}, `ЛІНА КОСТЕНКО\n\nМАРУСЯ ЧУРАЙ\n\nІсторичний роман у віршах\n\n${filler("Це було в Полтаві.")}`),
      ai: makeAi({ authors: ["Lina Kostenko"], title: "Marusia Churai", evidence: { author: "ЛІНА КОСТЕНКО", title: "МАРУСЯ ЧУРАЙ", series: null } }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Ліна Костенко"]);
    assert.equal(v.book.title, "Маруся Чурай");
    assert.notEqual(v.level, "LOW");
  });

  it("Стругацькі: множина в тексті, однина у відповіді — визначено", () => {
    const v = verifyBook({
      filename: "untitled (3).txt",
      extraction: makeExtraction("txt", {}, `Аркадій та Борис Стругацькі\n\nПІКНІК НА УЗБІЧЧІ\n\n${filler("Ми, звісно, говоримо про Зону.")}`),
      ai: makeAi({
        authors: ["Аркадій Стругацький", "Борис Стругацький"],
        title: "Пікнік на Узбіччі",
        evidence: { author: "Аркадій та Борис Стругацькі", title: "ПІКНІК НА УЗБІЧЧІ", series: null },
      }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.book.authors.length, 2);
    assert.notEqual(v.level, "LOW");
  });

  it("Сапковський: номер тому з цитати серії", () => {
    const v = verifyBook({
      filename: "xyz.txt",
      extraction: makeExtraction("txt", {}, `Andrzej Sapkowski\n\nOSTATNIE ŻYCZENIE\n\nSaga o Wiedźminie. Tom 1\n\n${filler("Potem mówiono.")}`),
      ai: makeAi({
        authors: ["Andrzej Sapkowski"],
        title: "Ostatnie życzenie",
        series: "Saga o Wiedźminie",
        evidence: { author: "Andrzej Sapkowski", title: "OSTATNIE ŻYCZENIE", series: "Saga o Wiedźminie. Tom 1" },
      }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.book.series, "Saga o Wiedźminie");
    assert.equal(v.book.seriesIndex, 1);
  });

  it("вигаданий автор з високою самооцінкою моделі — LOW", () => {
    const v = verifyBook({
      filename: "mystery.txt",
      extraction: makeExtraction("txt", {}, `Безіменний рукопис\n\n${filler("Хтось колись щось написав.")}`),
      ai: makeAi({
        authors: ["Володимир Котсубинський"],
        title: "Безіменний рукопис",
        confidence: 0.95,
        evidence: { author: "Хтось колись щось написав — відомий початок твору Володимира Котсубинського", title: "Безіменний рукопис", series: null },
      }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.level, "LOW");
  });
});

describe("Вирівнювання алфавіту", () => {
  it("латинські імена для кириличного тексту замінюються словами з тексту", () => {
    const v = verifyBook({
      filename: "untitled (3).txt",
      extraction: makeExtraction("txt", {}, `Аркадій та Борис Стругацькі\n\nПІКНІК НА УЗБІЧЧІ\n\n${filler("Ми, звісно, говоримо про Зону.")}`),
      ai: makeAi({
        authors: ["Arkadii Strugatsky", "Boris Strugatsky"],
        title: "The Picnic on the Periphery",
        evidence: { author: "Аркадій та Борис Стругацькі", title: "ПІКНІК НА УЗБІЧЧІ", series: null },
      }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Аркадій Стругацькі", "Борис Стругацькі"]);
    assert.equal(v.book.title, "Пікнік на узбіччі");
    assert.notEqual(v.level, "LOW");
  });

  it("зберігає діакритику оригіналу (польська)", () => {
    const v = verifyBook({
      filename: "x.txt",
      extraction: makeExtraction("txt", {}, `Andrzej Sapkowski\n\nOSTATNIE ŻYCZENIE\n\n${filler("Potem mówiono.")}`),
      ai: makeAi({ authors: ["Andrzej Sapkowski"], title: "Ostatnie życzenie" }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.book.title, "Ostatnie życzenie");
  });
});
