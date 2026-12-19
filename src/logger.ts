import fs from "node:fs";
import path from "node:path";


export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogEvent = Record<string, unknown> & { event: string };

/**
 * Структурований журнал у форматі JSON Lines.
 * Вміст книг сюди не потрапляє — лише метадані обробки.
 */
export class Logger {
  private stream: fs.WriteStream | null = null;
  readonly file: string | null;

  constructor(logDir: string | null, name = "ebook") {
    if (!logDir) {
      this.file = null;
      return;
    }

    fs.mkdirSync(logDir, { recursive: true });
    this.file = path.join(logDir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.jsonl`);
    this.stream = fs.createWriteStream(this.file, { flags: "a", encoding: "utf8" });
  }

  log(level: LogLevel, data: LogEvent): void {
    if (!this.stream) return;

    this.stream.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...data })}\n`);
  }

  debug(data: LogEvent): void {
    this.log("debug", data);
  }

  info(data: LogEvent): void {
    this.log("info", data);
  }

  warn(data: LogEvent): void {
    this.log("warn", data);
  }

  error(data: LogEvent): void {
    this.log("error", data);
  }

  close(): Promise<void> {
    const { stream } = this;

    if (!stream) return Promise.resolve();

    this.stream = null;
    return new Promise((resolve) => stream.end(resolve));
  }
}

/** Журнал, що нічого не записує (для тестів). */
export const nullLogger = new Logger(null);
