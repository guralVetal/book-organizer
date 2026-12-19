/** Синтетична «вхідна» колекція для інтеграційних тестів. */

import fs from "node:fs/promises";
import path from "node:path";

import { aiAnswer } from "./mockLmStudio.ts";
import { writeEpub, writeFb2 } from "./fixtures.ts";


const filler = (sentence: string) => `${sentence} `.repeat(30);

export async function buildInbox(input: string): Promise<void> {
  await fs.mkdir(path.join(input, "nested", "deeper"), { recursive: true });

  // EPUB з повними метаданими — має визначитися без AI.
  await writeEpub(path.join(input, "001.epub"), {
    title: "Тигролови",
    creators: [{ name: "Іван Багряний", role: "aut" }],
    language: "uk",
    chapters: [
      { id: "t", html: "<h1>Іван Багряний</h1><h2>Тигролови</h2>" },
      { id: "c", html: `<p>${filler("Експрес мчав на схід.")}</p>` },
    ],
  });

  // Ідентична копія.
  await fs.copyFile(path.join(input, "001.epub"), path.join(input, "nested", "copy of book.epub"));

  // Та сама книга у FB2 з беззмістовним ім'ям файлу.
  await writeFb2(path.join(input, "nested", "asdf.fb2"), {
    authors: [{ first: "Іван", last: "Багряний" }],
    title: "Тигролови",
    lang: "uk",
    body: [filler("Експрес мчав на схід.")],
  });

  // Книга серії у FB2.
  await writeFb2(path.join(input, "nested", "deeper", "book2.fb2"), {
    authors: [{ first: "Террі", last: "Пратчетт" }],
    title: "Вартові! Вартові!",
    sequence: { name: "Дискосвіт", number: 8 },
    body: [filler("Це було темної та бурхливої ночі.")],
  });

  // TXT без метаданих — визначається AI за титульною сторінкою.
  await fs.writeFile(path.join(input, "scan_77.txt"), `ЛІНА КОСТЕНКО\n\nМАРУСЯ ЧУРАЙ\n\nІсторичний роман у віршах\n\n${filler("Це було в Полтаві, як був я ще малим.")}`);

  // Неправильне ім'я файлу.
  await fs.writeFile(path.join(input, "Kafka - Der Process.txt"), `Іван Франко\nЗАХАР БЕРКУТ\nОбраз громадського життя Карпатської Русі в XIII віці\n\n${filler("Тухольська громада жила мирно.")}`);

  // Невідомий автор.
  await fs.writeFile(path.join(input, "mystery.txt"), `Безіменний рукопис\n\n${filler("Хтось колись щось написав.")}`);

  // AI «вигадує» автора, якого немає в тексті.
  await fs.writeFile(path.join(input, "invented.txt"), `Розділ 1\n\n${filler("Він довго дивився у вікно.")}`);

  // Пошкоджений PDF.
  await fs.writeFile(path.join(input, "broken.pdf"), "%PDF-1.4\nnot a real pdf");

  // Непідтримуваний файл.
  await fs.writeFile(path.join(input, "cover.jpg"), "jpg");
}

/** Відповіді «моделі» залежно від тексту книги. */
export function aiReplyFor(userContent: string): Record<string, unknown> {
  const payload = JSON.parse(userContent) as { text: string };
  const text = payload.text;

  if (text.includes("МАРУСЯ ЧУРАЙ")) {
    return aiAnswer({ authors: ["Ліна Костенко"], title: "Маруся Чурай", evidence: { author: "ЛІНА КОСТЕНКО", title: "МАРУСЯ ЧУРАЙ", series: null } });
  }

  if (text.includes("ЗАХАР БЕРКУТ")) {
    return aiAnswer({ authors: ["Іван Франко"], title: "Захар Беркут", evidence: { author: "Іван Франко", title: "ЗАХАР БЕРКУТ", series: null } });
  }

  if (text.includes("Він довго дивився")) {
    return aiAnswer({ authors: ["Лев Толстой"], title: "Анна Кареніна", confidence: 0.95 });
  }

  return aiAnswer({ authors: [], title: null, confidence: 0.1 });
}
