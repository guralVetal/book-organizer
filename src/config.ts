import fs from "node:fs";
import path from "node:path";

import type { EbookFormat } from "./types.ts";


export type DuplicateAction = "skip" | "move";

export type AppConfig = {
  inputDir: string;
  outputDir: string;
  excludedDirs: string[];
  formats: EbookFormat[];
  cacheDir: string;
  logDir: string;
  reportDir: string;

  lmStudio: {
    baseUrl: string;
    model: string;
    timeoutMs: number;
    reasoningEffort: string | null;
    maxRetries: number;
    retryBaseDelayMs: number;
  };
  ai: {
    enabled: boolean;
    concurrency: number;
    maxInputChars: number;
  };
  extraction: {
    concurrency: number;
    maxChars: number;
    pdfMaxPages: number;
    ocrEnabled: boolean;
    ocrLanguages: string;
    ocrMaxPages: number;
  };
  confidence: {
    high: number;
    medium: number;
  };
  catalog: {
    enabled: boolean;
    googleApiKey: string | null;
    minIntervalMs: number;
    cacheTtlDays: number;
    timeoutMs: number;
  };
  duplicateAction: DuplicateAction;
};

export const ALL_FORMATS: EbookFormat[] = ["epub", "fb2", "pdf", "txt"];

type Env = Record<string, string | undefined>;

/** Завантажує .env з поточної директорії, не перезаписуючи вже задані змінні. */
export function loadDotEnv(file = path.resolve(".env")): void {
  if (!fs.existsSync(file)) return;

  try {
    process.loadEnvFile(file);
  } catch (error) {
    console.warn(`Не вдалося прочитати ${file}: ${String(error)}`);
  }
}

function str(env: Env, key: string, fallback: string): string {
  const value = env[key]?.trim();
  return value ? value : fallback;
}

function int(env: Env, key: string, fallback: number, min = 0): number {
  const raw = env[key]?.trim();

  if (!raw) return fallback;

  const value = Number(raw);

  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Некоректне значення ${key}=${raw}: очікується число ≥ ${min}`);
  }

  return Math.floor(value);
}

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key]?.trim();

  if (!raw) return fallback;

  const value = Number(raw);

  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Некоректне значення ${key}=${raw}: очікується число 0..1`);
  }

  return value;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();

  if (!raw) return fallback;

  return ["1", "true", "yes", "on"].includes(raw);
}

function list(env: Env, key: string, fallback: string[]): string[] {
  const raw = env[key];

  if (raw === undefined) return fallback;

  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseFormats(value: string): EbookFormat[] {
  const formats = value
    .split(",")
    .map((item) => item.trim().toLowerCase().replace(/^\./, ""))
    .filter(Boolean);

  for (const format of formats) {
    if (!ALL_FORMATS.includes(format as EbookFormat)) {
      throw new Error(`Непідтримуваний формат: ${format}. Доступні: ${ALL_FORMATS.join(", ")}`);
    }
  }

  return [...new Set(formats)] as EbookFormat[];
}

export function loadConfig(env: Env = process.env): AppConfig {
  const reasoning = env.AI_REASONING_EFFORT?.trim();
  const duplicateAction = str(env, "DUPLICATE_ACTION", "skip");

  if (duplicateAction !== "skip" && duplicateAction !== "move") {
    throw new Error(`Некоректне значення DUPLICATE_ACTION=${duplicateAction}: skip | move`);
  }

  const config: AppConfig = {
    inputDir: path.resolve(str(env, "BOOKS_INPUT_DIR", "./Books/Inbox")),
    outputDir: path.resolve(str(env, "BOOKS_OUTPUT_DIR", "./Books/Library")),
    excludedDirs: list(env, "EXCLUDED_DIRS", [".git", "node_modules", ".ebook-cache"]),
    formats: parseFormats(str(env, "EBOOK_FORMATS", ALL_FORMATS.join(","))),
    cacheDir: path.resolve(str(env, "CACHE_DIR", "./.ebook-cache")),
    logDir: path.resolve(str(env, "LOG_DIR", "./logs")),
    reportDir: path.resolve(str(env, "REPORT_DIR", "./reports")),

    lmStudio: {
      baseUrl: str(env, "LM_STUDIO_BASE_URL", "http://127.0.0.1:1234/v1").replace(/\/+$/, ""),
      model: str(env, "LM_STUDIO_MODEL", "qwen3.8-4b-distill"),
      timeoutMs: int(env, "LM_STUDIO_TIMEOUT", 120000, 1000),
      reasoningEffort: reasoning ? reasoning : null,
      maxRetries: int(env, "AI_MAX_RETRIES", 2),
      retryBaseDelayMs: int(env, "AI_RETRY_BASE_DELAY_MS", 1000),
    },
    ai: {
      enabled: bool(env, "AI_ENABLED", true),
      concurrency: int(env, "AI_CONCURRENCY", 1, 1),
      maxInputChars: int(env, "AI_MAX_INPUT_CHARS", 3000, 500),
    },
    extraction: {
      concurrency: int(env, "EXTRACT_CONCURRENCY", 4, 1),
      maxChars: int(env, "EXTRACT_MAX_CHARS", 12000, 1000),
      pdfMaxPages: int(env, "PDF_MAX_PAGES", 8, 1),
      ocrEnabled: bool(env, "OCR_ENABLED", false),
      ocrLanguages: str(env, "OCR_LANGUAGES", "ukr+eng+rus+pol"),
      ocrMaxPages: int(env, "OCR_MAX_PAGES", 3, 1),
    },
    confidence: {
      high: num(env, "CONFIDENCE_HIGH", 0.8),
      medium: num(env, "CONFIDENCE_MEDIUM", 0.6),
    },
    catalog: {
      enabled: bool(env, "EXTERNAL_LOOKUP", false),
      googleApiKey: env.GOOGLE_BOOKS_API_KEY?.trim() || null,
      minIntervalMs: int(env, "CATALOG_MIN_INTERVAL_MS", 1100),
      cacheTtlDays: int(env, "CATALOG_CACHE_TTL_DAYS", 30),
      timeoutMs: int(env, "CATALOG_TIMEOUT", 15000, 1000),
    },
    duplicateAction,
  };

  if (config.confidence.medium > config.confidence.high) {
    throw new Error("CONFIDENCE_MEDIUM не може бути більшим за CONFIDENCE_HIGH");
  }

  return config;
}
