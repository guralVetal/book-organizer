import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { validateAiResponse } from "../src/ai/aiSchema.ts";
import { buildPromptPayload, LmStudioBookAnalyzer, shouldAnalyze } from "../src/ai/ebookAnalyzer.ts";
import { LmStudioClient, LmStudioError } from "../src/ai/lmStudioClient.ts";
import { emptyMetadata } from "../src/extractors/common.ts";
import type { ExtractionResult } from "../src/types.ts";
import { aiAnswer, createMockFetch, type MockReply } from "./helpers/mockLmStudio.ts";


function client(replies: MockReply[], overrides: Partial<ConstructorParameters<typeof LmStudioClient>[0]> = {}) {
  const mock = createMockFetch(replies);
  const instance = new LmStudioClient({
    baseUrl: "http://lmstudio.test/v1",
    model: "test-model",
    timeoutMs: 2000,
    reasoningEffort: "none",
    maxRetries: 2,
    retryBaseDelayMs: 1,
    fetch: mock.fetch,
    ...overrides,
  });

  return { client: instance, calls: mock.calls };
}

function extraction(overrides: Partial<ExtractionResult> = {}): ExtractionResult {
  return {
    format: "txt",
    metadata: emptyMetadata(),
    metadataSources: [],
    sections: [],
    text: "",
    textQuality: "good",
    textIsbns: [],
    warnings: [],
    durationMs: 1,
    ...overrides,
  };
}

const request = { system: "s", user: "u", schemaName: "x", schema: {}, maxTokens: 10, validate: validateAiResponse };

describe("LmStudioClient", () => {
  it("надсилає OpenAI-сумісний запит з моделлю, json_schema і reasoning_effort із конфігурації", async () => {
    const { client: c, calls } = client([{ kind: "json", content: aiAnswer({ title: "Xanadu", authors: ["A B"] }) }]);
    const result = await c.chatJson(request);

    assert.equal(calls[0]?.url, "http://lmstudio.test/v1/chat/completions");
    assert.equal(calls[0]?.body?.model, "test-model");
    assert.equal(calls[0]?.body?.reasoning_effort, "none");
    assert.equal(calls[0]?.body?.temperature, 0);
    assert.equal((calls[0]?.body?.response_format as { type: string }).type, "json_schema");
    assert.equal(result.data.title, "Xanadu");
    assert.equal(result.attempts, 1);
    assert.equal(result.promptTokens, 100);
    assert.equal(result.completionTokens, 50);
  });

  it("не надсилає reasoning_effort, якщо він не заданий", async () => {
    const { client: c, calls } = client([{ kind: "json", content: aiAnswer() }], { reasoningEffort: null });
    await c.chatJson(request);
    assert.equal("reasoning_effort" in (calls[0]?.body ?? {}), false);
  });

  it("повторює запит із затримкою після помилки 503 і мережевої помилки", async () => {
    const { client: c, calls } = client([{ kind: "http", status: 503 }, { kind: "network-error" }, { kind: "json", content: aiAnswer({ title: "Ok" }) }]);
    const result = await c.chatJson(request);

    assert.equal(calls.length, 3);
    assert.equal(result.attempts, 3);
    assert.equal(result.data.title, "Ok");
  });

  it("не повторює запит після помилки 400 (наприклад, модель не знайдено)", async () => {
    const { client: c, calls } = client([{ kind: "http", status: 400, body: "model not found" }]);

    await assert.rejects(c.chatJson(request), (error: LmStudioError) => error.kind === "http" && error.status === 400);
    assert.equal(calls.length, 1);
  });

  it("LM Studio недоступна: після всіх спроб — помилка kind=unavailable", async () => {
    const { client: c, calls } = client([{ kind: "network-error" }]);

    await assert.rejects(c.chatJson(request), (error: LmStudioError) => {
      assert.equal(error.kind, "unavailable");
      assert.equal(error.attempts, 3);
      assert.match(error.message, /ECONNREFUSED/);
      return true;
    });
    assert.equal(calls.length, 3);
  });

  it("тайм-аут запиту", async () => {
    const { client: c } = client([{ kind: "hang" }], { timeoutMs: 1000, maxRetries: 0 });
    await assert.rejects(c.chatJson(request), (error: LmStudioError) => error.kind === "timeout");
  });

  it("некоректний JSON від моделі: повтор, потім помилка invalid-response", async () => {
    const { client: c, calls } = client([{ kind: "raw-content", content: "Sorry, I cannot help {broken" }]);

    await assert.rejects(c.chatJson(request), (error: LmStudioError) => error.kind === "invalid-response");
    assert.equal(calls.length, 3);
  });

  it("JSON у ```-блоці та з <think> розбирається", async () => {
    const content = `<think>hmm {"a":1}</think>\n\`\`\`json\n${JSON.stringify(aiAnswer({ title: "Кобзар" }))}\n\`\`\``;
    const { client: c } = client([{ kind: "raw-content", content }]);

    assert.equal((await c.chatJson(request)).data.title, "Кобзар");
  });

  it("JSON, що не відповідає схемі, відхиляється", async () => {
    const { client: c } = client([{ kind: "json", content: { foo: "bar" } }], { maxRetries: 0 });
    await assert.rejects(c.chatJson(request), /схемі/);
  });

  it("healthCheck повідомляє про недоступний сервер", async () => {
    const { client: c } = client([{ kind: "network-error" }]);
    const health = await c.healthCheck();

    assert.equal(health.ok, false);
    assert.ok(health.error);
  });
});

describe("validateAiResponse", () => {
  it("нормалізує значення: null-слова, ISBN, відсоткову впевненість, рядок авторів", () => {
    const result = validateAiResponse({
      authors: "Шевченко, Тарас",
      translators: ["Unknown"],
      title: "Кобзар",
      series: "null",
      seriesNumber: 3,
      isbn: "978-0-306-40615-7",
      year: "1840",
      confidence: 85,
      evidence: { author: "Т. Шевченко", title: null, series: null },
    });

    assert.deepEqual(result.authors, ["Тарас Шевченко"]);
    assert.deepEqual(result.translators, []);
    assert.equal(result.series, null);
    assert.equal(result.seriesNumber, null);
    assert.equal(result.isbn, "9780306406157");
    assert.equal(result.year, 1840);
    assert.equal(result.confidence, 0.85);
  });

  it("невалідний ISBN і неможливий рік стають null", () => {
    const result = validateAiResponse(aiAnswer({ isbn: "123", year: 3021 }));

    assert.equal(result.isbn, null);
    assert.equal(result.year, null);
  });

  it("відхиляє не-об'єкти й відповіді без ключових полів", () => {
    assert.throws(() => validateAiResponse([1, 2]));
    assert.throws(() => validateAiResponse("text"));
    assert.throws(() => validateAiResponse({ foo: 1 }));
    assert.throws(() => validateAiResponse({ authors: 42, title: "x" }));
  });
});

describe("ebookAnalyzer", () => {
  it("не надсилає моделі всю книгу — лише обмежений фрагмент", () => {
    const payload = buildPromptPayload(
      { id: "1", filename: "x.txt", extraction: extraction({ text: "Слово. ".repeat(10000) }) },
      3000,
    );

    assert.ok(payload.text.length <= 3000);
  });

  it("AI не потрібен для EPUB/FB2 з повними метаданими, що узгоджуються з текстом", () => {
    const metadata = { ...emptyMetadata(), title: "Тигролови", authors: ["Іван Багряний"] };
    const decision = shouldAnalyze(
      extraction({
        format: "epub",
        metadata,
        text: "Іван Багряний\nТигролови\n" + "текст ".repeat(100),
        sections: [{ kind: "title-page", text: "Іван Багряний Тигролови" }],
      }),
    );

    assert.equal(decision.needed, false);
  });

  it("AI потрібен без метаданих і для PDF, властивості якого не підтверджує текст", () => {
    assert.equal(shouldAnalyze(extraction()).needed, true);

    const pdfMetadata = { ...emptyMetadata(), title: "Report Final", authors: ["John Doe"] };
    assert.equal(shouldAnalyze(extraction({ format: "pdf", metadata: pdfMetadata, text: "Зовсім інший текст книги" })).needed, true);
    assert.equal(
      shouldAnalyze(extraction({ format: "pdf", metadata: pdfMetadata, text: "REPORT FINAL\nby John Doe\n..." })).needed,
      false,
    );
  });

  it("помилку моделі повертає як результат, а не кидає виняток", async () => {
    const { client: c } = client([{ kind: "network-error" }], { maxRetries: 0 });
    const analyzer = new LmStudioBookAnalyzer(c, { maxInputChars: 1000 });
    const [outcome] = await analyzer.analyze([{ id: "a", filename: "a.txt", extraction: extraction({ text: "abc" }) }]);

    assert.equal(outcome?.analysis, null);
    assert.match(outcome?.error ?? "", /недоступна/);
  });

  it("повертає провалідований аналіз і дані про виклик", async () => {
    const { client: c, calls } = client([{ kind: "json", content: aiAnswer({ authors: ["Ліна Костенко"], title: "Маруся Чурай" }) }]);
    const analyzer = new LmStudioBookAnalyzer(c, { maxInputChars: 1000 });
    const [outcome] = await analyzer.analyze([{ id: "a", filename: "a.txt", extraction: extraction({ text: "Ліна Костенко. Маруся Чурай" }) }]);

    assert.deepEqual(outcome?.analysis?.authors, ["Ліна Костенко"]);
    assert.equal(outcome?.call?.model, "mock-model");
    assert.equal(calls.length, 1);

    const sent = JSON.parse(String((calls[0]?.body?.messages as Array<{ content: string }>)[1]?.content));
    assert.equal(sent.filename, "a.txt");
  });
});
