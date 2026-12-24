/**
 * Isolated Fresh ADI Instance Manager for E2E Tests.
 *
 * Spawns a real `adi-app` binary against a brand-new temporary `$HOME` directory
 * (`$HOME/.adi/mono`) on an ephemeral `127.0.0.1:<port>` listener, serving the
 * freshly built `dist-primary` via `ADI_PRIMARY_UI_DIST`.
 *
 * Guarantees:
 *   - Never touches the developer's real `~/.adi/mono` store or `app.adi`.
 *   - Never touches `adi-dns` or binds port 8000 / 10080.
 *   - Disables usage telemetry (`DO_NOT_TRACK=1`), or every run counts as a new install.
 *   - Supports seeding real local CLI login metadata (`~/.claude.json`, `~/.codex/auth.json`)
 *     and calling real `/api/*` endpoints so E2E tests exercise the actual Rust backend.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DIST_PRIMARY_DIR, pause, until } from "./harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "../../../../..");

function base64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Find an available ephemeral TCP port on 127.0.0.1. */
export function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

/** Locate the freshest available `adi-app` binary. */
export function resolveAdiAppBinary(explicitBin = "") {
  const candidates = [
    explicitBin,
    process.env.ADI_APP_BIN || "",
    resolve(REPO_ROOT, "target/debug/adi-app"),
    resolve(REPO_ROOT, "target/release/adi-app"),
    "/Applications/ADI.app/Contents/Resources/adi-app",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    `Could not find an adi-app binary. Checked:\n  - ${candidates.join("\n  - ")}\nBuild one with: cargo build -p adi-app`,
  );
}

/**
 * Boot an isolated, writable, fresh `adi-app` instance backed by a temporary `$HOME`.
 *
 * @param {object} [options]
 * @param {string} [options.bin]        Explicit path to `adi-app` binary
 * @param {string} [options.distDir]    Path to `dist-primary` directory
 * @param {boolean} [options.keepDir]   Keep temp home directory after `close()` (for debugging)
 * @param {string} [options.pathEnv]    Override `PATH` (e.g. stripped PATH to test zero-CLI hosts)
 * @param {number} [options.readyTimeoutMs] Max time to wait for `/api/health` (default 20000)
 */
export async function startFreshAdiInstance(options = {}) {
  const bin = resolveAdiAppBinary(options.bin);
  const distDir = options.distDir || DIST_PRIMARY_DIR;
  if (!existsSync(resolve(distDir, "index.html"))) {
    throw new Error(
      `Missing ${resolve(distDir, "index.html")}. Run \`bun run build:primary\` first.`,
    );
  }

  const homeDir = await mkdtemp(join(tmpdir(), "adi-e2e-fresh-"));
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const logs = [];

  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    ADI_PRIMARY_UI_DIST: distDir,
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    RUST_LOG: process.env.E2E_ADI_LOG || "warn,adi_app=info",
  };
  // Prevent leaking host overrides into the isolated fresh instance.
  delete env.ADI_DIR;
  delete env.ADI_FLAVOR;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  if (options.pathEnv !== undefined) {
    env.PATH = options.pathEnv;
  }

  const proc = Bun.spawn([bin, `127.0.0.1:${port}`], {
    cwd: homeDir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  async function pumpStream(stream, prefix) {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            logs.push(`[${prefix}] ${line}`);
            if (logs.length > 200) logs.shift();
          }
        }
      }
    } catch {
      // Stream closed during shutdown.
    }
  }
  void pumpStream(proc.stdout, "out");
  void pumpStream(proc.stderr, "err");

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      proc.kill("SIGTERM");
    } catch {}
    const exited = await Promise.race([
      proc.exited.then(() => true).catch(() => true),
      pause(3000).then(() => false),
    ]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      await proc.exited.catch(() => {});
    }
    if (!options.keepDir) {
      await rm(homeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  try {
    await until(
      async () => {
        if (proc.exitCode !== null) {
          throw new Error(
            `adi-app exited early with code ${proc.exitCode}.\n${logs.slice(-30).join("\n")}`,
          );
        }
        const res = await fetch(`${origin}/api/health`);
        return res.ok;
      },
      `fresh adi-app listening on ${origin}`,
      options.readyTimeoutMs ?? 20000,
    );
  } catch (err) {
    await close();
    throw err;
  }

  /** Call a real API endpoint on the fresh instance. */
  async function api(path, body) {
    const res = await fetch(`${origin}${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: {
        Origin: origin,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, ok: res.ok, data: json, text };
  }

  /** Seed non-secret Claude Code login metadata inside the isolated `$HOME/.claude.json`. */
  async function seedClaudeLogin({
    email = "ihor@example.com",
    organizationType = "claude_max",
    planDisplayName,
  } = {}) {
    const oauthAccount = {
      emailAddress: email,
      organizationType,
      ...(planDisplayName ? { planDisplayName } : {}),
    };
    await writeFile(join(homeDir, ".claude.json"), JSON.stringify({ oauthAccount }, null, 2));
  }

  /** Seed non-secret Codex login metadata inside the isolated `$HOME/.codex/auth.json`. */
  async function seedCodexLogin({ email = "ihor@withadi.dev", plan = "plus" } = {}) {
    const codexDir = join(homeDir, ".codex");
    await mkdir(codexDir, { recursive: true });
    const header = base64Url(JSON.stringify({ alg: "none", typ: "JWT" }));
    const payload = base64Url(
      JSON.stringify({
        email,
        "https://api.openai.com/auth": { chatgpt_plan_type: plan },
      }),
    );
    await writeFile(
      join(codexDir, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: `${header}.${payload}.sig` } }),
    );
  }

  /** Remove seeded local login files inside the isolated `$HOME`. */
  async function clearSeededLogins() {
    await rm(join(homeDir, ".claude.json"), { force: true }).catch(() => {});
    await rm(join(homeDir, ".codex", "auth.json"), { force: true }).catch(() => {});
    await rm(join(homeDir, ".gemini", "google_accounts.json"), { force: true }).catch(() => {});
  }

  return {
    origin,
    port,
    homeDir,
    storeDir: join(homeDir, ".adi", "mono"),
    bin,
    logs,
    api,
    seedClaudeLogin,
    seedCodexLogin,
    clearSeededLogins,
    close,
  };
}
