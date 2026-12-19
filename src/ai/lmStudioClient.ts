/**
 * Клієнт OpenAI-сумісного API LM Studio:
 * тайм-аути, повтори з експоненційною затримкою, структурований JSON-вивід і його валідація.
 */

import type { Logger } from "../logger.ts";
import { sleep } from "../utils/concurrency.ts";
import { errorMessage } from "../utils/text.ts";


export type LmStudioErrorKind = "unavailable" | "timeout" | "http" | "invalid-response" | "aborted";

export class LmStudioError extends Error {
  constructor(
    message: string,
    readonly kind: LmStudioErrorKind,
    readonly retryable: boolean,
    readonly status: number | null = null,
    readonly attempts = 1,
  ) {
    super(message);
    this.name = "LmStudioError";
  }
}

export type LmStudioClientOptions = {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  reasoningEffort: string | null;
  maxRetries: number;
  retryBaseDelayMs: number;
  fetch?: typeof fetch;
  logger?: Logger;
};

export type ChatJsonRequest<T> = {
  system: string;
  user: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  /** Перевіряє розібраний JSON і повертає типізований результат або кидає помилку. */
  validate: (value: unknown) => T;
  signal?: AbortSignal;
  /** Мітка для журналу (наприклад, ім'я файлу). */
  label?: string;
};

export type ChatJsonResult<T> = {
  data: T;
  model: string;
  durationMs: number;
  attempts: number;
  promptTokens: number | null;
  completionTokens: number | null;
};

type ChatResponse = {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

/** Витягує JSON-об'єкт з відповіді моделі (прибирає <think>, ```json тощо). */
export function extractJsonObject(content: string): unknown {
  const cleaned = content
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/```(?:json)?/gi, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end <= start) {
    throw new Error("У відповіді моделі немає JSON-об'єкта");
  }

  return JSON.parse(cleaned.slice(start, end + 1));
}

export class LmStudioClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: LmStudioClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  get model(): string {
    return this.options.model;
  }

  /** Перевіряє, чи сервер доступний і чи завантажена потрібна модель. */
  async healthCheck(signal?: AbortSignal): Promise<{ ok: boolean; models: string[]; modelLoaded: boolean; error: string | null }> {
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}/models`, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        return { ok: false, models: [], modelLoaded: false, error: `HTTP ${response.status}` };
      }

      const data = (await response.json()) as { data?: Array<{ id?: string }> };
      const models = (data.data ?? []).map((model) => model.id ?? "").filter(Boolean);

      return { ok: true, models, modelLoaded: models.includes(this.options.model), error: null };
    } catch (error) {
      return { ok: false, models: [], modelLoaded: false, error: errorMessage(error) };
    }
  }

  async chatJson<T>(request: ChatJsonRequest<T>): Promise<ChatJsonResult<T>> {
    const maxAttempts = 1 + this.options.maxRetries;
    const started = Date.now();
    let lastError: LmStudioError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (request.signal?.aborted) {
        throw new LmStudioError("Запит скасовано", "aborted", false, null, attempt);
      }

      const attemptStarted = Date.now();

      try {
        // Спроби навмисно послідовні: повтор лише після невдачі попередньої.
        // eslint-disable-next-line no-await-in-loop
        const result = await this.attempt(request);
        const durationMs = Date.now() - started;

        this.options.logger?.info({
          event: "ai_request",
          label: request.label,
          model: result.model,
          durationMs,
          attempts: attempt,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
        });

        return { ...result, durationMs, attempts: attempt };
      } catch (error) {
        lastError =
          error instanceof LmStudioError ? error : new LmStudioError(errorMessage(error), "invalid-response", true);

        this.options.logger?.warn({
          event: "ai_request_failed",
          label: request.label,
          attempt,
          maxAttempts,
          kind: lastError.kind,
          status: lastError.status,
          error: lastError.message,
          durationMs: Date.now() - attemptStarted,
        });

        if (!lastError.retryable || attempt === maxAttempts) break;

        const delay = this.options.retryBaseDelayMs * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);

        try {
          // eslint-disable-next-line no-await-in-loop
          await sleep(delay, request.signal);
        } catch {
          throw new LmStudioError("Запит скасовано", "aborted", false, null, attempt);
        }
      }
    }

    const error = lastError ?? new LmStudioError("Невідома помилка", "invalid-response", false);
    throw new LmStudioError(error.message, error.kind, error.retryable, error.status, maxAttempts);
  }

  private async attempt<T>(request: ChatJsonRequest<T>): Promise<Omit<ChatJsonResult<T>, "durationMs" | "attempts">> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
      temperature: 0,
      max_tokens: request.maxTokens,
      stream: false,
      response_format: {
        type: "json_schema",
        json_schema: { name: request.schemaName, strict: true, schema: request.schema },
      },
    };

    if (this.options.reasoningEffort) {
      body.reasoning_effort = this.options.reasoningEffort;
    }

    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response: Response;

    try {
      response = await this.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (request.signal?.aborted) throw new LmStudioError("Запит скасовано", "aborted", false);
      if (timeout.aborted) throw new LmStudioError(`Тайм-аут ${this.options.timeoutMs} мс`, "timeout", true);

      throw new LmStudioError(`LM Studio недоступна (${this.options.baseUrl}): ${describeNetworkError(error)}`, "unavailable", true);
    }

    let text: string;

    try {
      text = await response.text();
    } catch (error) {
      if (timeout.aborted) throw new LmStudioError(`Тайм-аут ${this.options.timeoutMs} мс`, "timeout", true);
      throw new LmStudioError(`Обірване з'єднання: ${errorMessage(error)}`, "unavailable", true);
    }

    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new LmStudioError(`HTTP ${response.status}: ${text.slice(0, 300)}`, "http", retryable, response.status);
    }

    let data: ChatResponse;

    try {
      data = JSON.parse(text) as ChatResponse;
    } catch {
      throw new LmStudioError(`Відповідь сервера не є JSON: ${text.slice(0, 200)}`, "invalid-response", true);
    }

    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      throw new LmStudioError("Порожня відповідь моделі", "invalid-response", true);
    }

    let parsed: unknown;

    try {
      parsed = extractJsonObject(content);
    } catch (error) {
      throw new LmStudioError(`Некоректний JSON від моделі: ${errorMessage(error)}`, "invalid-response", true);
    }

    let validated: T;

    try {
      validated = request.validate(parsed);
    } catch (error) {
      throw new LmStudioError(`JSON не відповідає схемі: ${errorMessage(error)}`, "invalid-response", true);
    }

    return {
      data: validated,
      model: data.model ?? this.options.model,
      promptTokens: data.usage?.prompt_tokens ?? null,
      completionTokens: data.usage?.completion_tokens ?? null,
    };
  }
}

function describeNetworkError(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;

  if (cause?.code) return `${cause.code}${cause.message ? ` — ${cause.message}` : ""}`;

  return errorMessage(error);
}
