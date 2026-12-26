
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CLI_TIMEOUT_MS } from "./types";

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------- Claude CLI
interface ClaudeCliJson {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Resolve the absolute path to the claude binary. In the Trigger cloud image the
 * package is installed into the image node_modules (additionalPackages) but the
 *  bin is NOT on PATH and the task cwd is the bundle dir — so we resolve
 * the package via createRequire and exec node_modules/.bin/claude by absolute
 * path. On the VPS (claude installed globally) none of those exist on disk, so we
 * fall back to CLAUDE_BIN or PATH `claude`. Works in both environments.
 */
function resolveClaudeBin(): string {
  try {
    const pkgJson = require.resolve("@anthropic-ai/claude-code/package.json");
    const pkgDir = dirname(pkgJson);                 // .../node_modules/@anthropic-ai/claude-code
    const nodeModules = dirname(dirname(pkgDir));    // .../node_modules
    const candidates = [join(nodeModules, ".bin", "claude")];
    try {
      const pkg = JSON.parse(readFileSync(pkgJson, "utf8")) as { bin?: string | Record<string, string> };
      const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.claude;
      if (rel) candidates.push(join(pkgDir, rel));
    } catch { /* ignore malformed package.json */ }
    for (const c of candidates) if (existsSync(c)) return c;
  } catch { /* package not installed on disk (VPS global case) — fall through */ }
  return process.env.CLAUDE_BIN || "claude";
}

/**
 * Run the headless Claude Code CLI on the owner subscription. Returns the model
 * text + token usage. Throws on missing CLI, error result, or empty output —
 * the caller (propose) catches and falls back to DeepSeek. ANTHROPIC_API_KEY is
 * explicitly stripped from the child env so a stray key can never route this
 * through the billed API instead of the subscription. CLAUDE_CODE_OAUTH_TOKEN
 * (the injected subscription token) is preserved — Claude Code reads it for auth.
 */
export function runClaudeCli(prompt: string, model: string): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  return new Promise((resolve, reject) => {
    const HOME = process.env.CLAUDE_CWD || "/tmp/claude-home";
    mkdirSync(HOME, { recursive: true });
    const env = { ...process.env, HOME, ANTHROPIC_API_KEY: "" }; // subscription-only; keep CLAUDE_CODE_OAUTH_TOKEN
    const bin = resolveClaudeBin();
    const child = execFile(
      bin,
      ["-p", "--model", model, "--output-format", "json", "--dangerously-skip-permissions"],
      { timeout: CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, cwd: HOME, env },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`claude cli (${model}): ${err.message.slice(0, 160)} ${String(stderr).slice(0, 160)}`));
        let j: ClaudeCliJson;
        try { j = JSON.parse(stdout) as ClaudeCliJson; }
        catch { return reject(new Error(`claude cli (${model}): non-JSON output: ${stdout.slice(0, 160)}`)); }
        if (j.is_error || j.subtype !== "success") {
          return reject(new Error(`claude cli (${model}) error: ${String(j.result ?? j.subtype).slice(0, 160)}`));
        }
        const text = j.result ?? "";
        if (!text.trim()) return reject(new Error(`claude cli (${model}): empty result`));
        resolve({ text, inputTokens: j.usage?.input_tokens ?? 0, outputTokens: j.usage?.output_tokens ?? 0 });
      },
    );
    child.stdin?.write(prompt);
    child.stdin?.end();
  });
}
