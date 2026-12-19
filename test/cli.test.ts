import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir, removeDir } from "./helpers/fixtures.ts";
import { aiReplyFor, buildInbox } from "./helpers/library.ts";


const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** HTTP-сервер, що імітує OpenAI-сумісний API LM Studio. */
function startMockLmStudio(): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");

      if (req.url?.endsWith("/models")) {
        res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
        return;
      }

      count++;
      const parsed = JSON.parse(body) as { messages: Array<{ content: string }> };
      const content = JSON.stringify(aiReplyFor(parsed.messages[1]?.content ?? "{}"));
      res.end(JSON.stringify({ model: "mock-model", choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        requests: () => count,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(projectRoot, "src", "cli.ts"), ...args], {
      cwd: projectRoot,
      env: { ...process.env, NO_COLOR: "1", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("CLI (наскрізно)", () => {
  let root: string;
  let input: string;
  let output: string;
  let lm: Awaited<ReturnType<typeof startMockLmStudio>>;
  let env: Record<string, string>;

  before(async () => {
    root = await makeTempDir();
    input = path.join(root, "Inbox");
    output = path.join(root, "Library");
    await buildInbox(input);
    lm = await startMockLmStudio();
    env = {
      LM_STUDIO_BASE_URL: lm.url,
      LM_STUDIO_MODEL: "mock-model",
      CACHE_DIR: path.join(root, "cache"),
      LOG_DIR: path.join(root, "logs"),
      REPORT_DIR: path.join(root, "reports"),
      EXTERNAL_LOOKUP: "false",
    };
  });

  after(async () => {
    await lm.close();
    await removeDir(root);
  });

  it("scan показує файли, формати й однакові файли", async () => {
    const { code, stdout } = await runCli(["scan", "--input", input], env);

    assert.equal(code, 0, stdout);
    assert.match(stdout, /Знайдено файлів: 9/);
    assert.match(stdout, /ОДНАКОВІ ФАЙЛИ/);
    assert.match(stdout, /pdf: 1/);
  });

  it("organize без --apply — попередній перегляд; звіт JSON створено", async () => {
    const { code, stdout } = await runCli(["organize", "--input", input, "--output", output], env);

    assert.equal(code, 0, stdout);
    assert.match(stdout, /попередній перегляд/);
    assert.match(stdout, /Маруся Чурай/);
    assert.match(stdout, /Needs Review/);
    assert.match(stdout, /ДУБЛІКАТИ/);
    assert.match(stdout, /Час: усього/);
    await assert.rejects(fs.access(output));

    const reports = await fs.readdir(path.join(root, "reports"));
    const report = JSON.parse(await fs.readFile(path.join(root, "reports", reports[0] ?? ""), "utf8"));
    assert.equal(report.dryRun, true);
    assert.equal(report.summary.filesFound, 9);
    assert.equal(lm.requests(), 4);
  });

  it("--format фільтрує формати", async () => {
    const { stdout } = await runCli(["analyze", "--input", input, "--format", "fb2"], env);
    assert.match(stdout, /Знайдено файлів: 2/);
  });

  it("organize --apply переміщує файли; undo повертає їх", async () => {
    const journal = path.join(root, "moves.jsonl");
    const apply = await runCli(["organize", "--input", input, "--output", output, "--apply", "--journal", journal], env);

    assert.equal(apply.code, 0, apply.stdout + apply.stderr);
    assert.match(apply.stdout, /Переміщено:\s+\d+/);
    await fs.access(path.join(output, "Іван Багряний", "Тигролови", "Тигролови.epub"));
    assert.equal(lm.requests(), 4, "повторні запуски беруть AI-результати з кешу");

    const undo = await runCli(["undo", "--journal", journal, "--apply"], env);
    assert.equal(undo.code, 0, undo.stdout + undo.stderr);
    await fs.access(path.join(input, "001.epub"));
    await fs.access(path.join(input, "scan_77.txt"));
  });

  it("недоступна LM Studio не зупиняє роботу", async () => {
    const { code, stdout } = await runCli(["analyze", "--input", input, "--force-reanalyze"], { ...env, LM_STUDIO_BASE_URL: "http://127.0.0.1:9/v1" });

    assert.equal(code, 0);
    assert.match(stdout, /LM Studio недоступна/);
    assert.match(stdout, /Тигролови/);
  });
});
