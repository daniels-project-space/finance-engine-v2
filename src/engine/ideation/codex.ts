
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CLI_TIMEOUT_MS, CODEX_EVOLUTION_MODEL, CODEX_REASONING_EFFORT } from "./types";

const require = createRequire(import.meta.url);

function resolveCodexBin(): string {
  try {
    const pkgJson = require.resolve("@openai/codex/package.json");
    const pkgDir = dirname(pkgJson);
    const nodeModules = dirname(dirname(pkgDir));
    const candidates = [join(nodeModules, ".bin", "codex")];
    const pkg = JSON.parse(readFileSync(pkgJson, "utf8")) as { bin?: string | Record<string, string> };
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.codex;
    if (rel) candidates.push(join(pkgDir, rel));
    for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  } catch { /* local global binary fallback */ }
  return process.env.CODEX_BIN || "codex";
}

function codexSubscriptionEnv(runHome: string): NodeJS.ProcessEnv {
  const encoded = process.env.CODEX_AUTH_JSON_B64;
  const raw = process.env.CODEX_AUTH_JSON;
  if (encoded || raw) {
    mkdirSync(runHome, { recursive: true });
    const json = encoded ? Buffer.from(encoded, "base64").toString("utf8") : raw!;
    JSON.parse(json);
    const authPath = join(runHome, "auth.json");
    writeFileSync(authPath, json, { mode: 0o600 });
    chmodSync(authPath, 0o600);
  }
  const localHome = process.env.CODEX_HOME ?? join(process.env.HOME ?? "/root", ".codex");
  const codexHome = encoded || raw || process.env.CODEX_ACCESS_TOKEN ? runHome : localHome;
  if (!process.env.CODEX_ACCESS_TOKEN && !existsSync(join(codexHome, "auth.json"))) {
    throw new Error("Codex subscription auth is not configured");
  }
  return { ...process.env, CODEX_HOME: codexHome, OPENAI_API_KEY: "", CODEX_API_KEY: "" };
}

/** Run Codex headlessly with ChatGPT subscription auth; platform API keys are disabled. */
export function runCodexCli(
  prompt: string,
  model = CODEX_EVOLUTION_MODEL,
): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  return new Promise((resolve, reject) => {
    const runKey = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tmp = join("/tmp", `finance-codex-${runKey}`);
    const runHome = join(tmp, "home");
    const outputPath = join(tmp, "final.txt");
    mkdirSync(tmp, { recursive: true });
    let env: NodeJS.ProcessEnv;
    try { env = codexSubscriptionEnv(runHome); }
    catch (error) { rmSync(tmp, { recursive: true, force: true }); reject(error); return; }
    const child = execFile(
      resolveCodexBin(),
      [
        "exec", "--model", model,
        "--config", `model_reasoning_effort=\"${CODEX_REASONING_EFFORT}\"`,
        "--dangerously-bypass-approvals-and-sandbox", "--ignore-user-config",
        "--ephemeral", "--skip-git-repo-check",
        "--output-last-message", outputPath,
        prompt,
      ],
      { timeout: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, cwd: "/tmp", env },
      (err, stdout, stderr) => {
        try {
          if (err) return reject(new Error(`codex cli (${model}): ${err.message.slice(0, 160)} ${String(stderr).slice(-160)}`));
          const saved = existsSync(outputPath) ? readFileSync(outputPath, "utf8").trim() : "";
          const text = saved || String(stdout).trim();
          if (!text) return reject(new Error(`codex cli (${model}): empty result`));
          // The Codex CLI does not expose stable per-run token totals here. The
          // subscription path is flat-rate, so these remain zero-valued metrics.
          resolve({ text, inputTokens: 0, outputTokens: 0 });
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    );
    // execFile gives the child a pipe for stdin. Codex appends piped stdin to an
    // argument prompt and waits for EOF, so close it immediately.
    child.stdin?.end();
  });
}
