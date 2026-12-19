/** Підмінний fetch для LM Studio: жодного реального сервера в тестах. */

export type MockReply =
  | { kind: "json"; content: unknown; usage?: { prompt_tokens: number; completion_tokens: number } }
  | { kind: "raw-content"; content: string }
  | { kind: "http"; status: number; body?: string }
  | { kind: "network-error" }
  | { kind: "hang" };

export type MockCall = { url: string; body: Record<string, unknown> | null };

export function createMockFetch(replies: MockReply[] | ((call: MockCall, index: number) => MockReply)) {
  const calls: MockCall[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const call = { url, body };
    calls.push(call);

    const index = calls.length - 1;
    const reply = typeof replies === "function" ? replies(call, index) : replies[Math.min(index, replies.length - 1)];

    if (!reply) throw new Error("Немає підготовленої відповіді");

    switch (reply.kind) {
      case "network-error": {
        const error = new TypeError("fetch failed");
        (error as { cause?: unknown }).cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1234"), { code: "ECONNREFUSED" });
        throw error;
      }

      case "hang":
        return new Promise<Response>((_, reject) => {
          // Справжній fetch утримує event loop відкритим сокетом; тут цю роль виконує таймер.
          const keepAlive = setInterval(() => undefined, 1000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearInterval(keepAlive);
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });

      case "http":
        return new Response(reply.body ?? "error", { status: reply.status });

      case "raw-content":
        return Response.json({ model: "mock-model", choices: [{ message: { content: reply.content } }] });

      case "json":
        return Response.json({
          model: "mock-model",
          choices: [{ message: { content: JSON.stringify(reply.content) } }],
          usage: reply.usage ?? { prompt_tokens: 100, completion_tokens: 50 },
        });
    }
  }) as typeof fetch;

  return { fetch: mockFetch, calls };
}

export function aiAnswer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    authors: [],
    translators: [],
    title: null,
    series: null,
    seriesNumber: null,
    volume: null,
    standalone: null,
    language: null,
    isbn: null,
    publisher: null,
    year: null,
    edition: null,
    confidence: 0.9,
    evidence: { author: null, title: null, series: null },
    ...overrides,
  };
}
