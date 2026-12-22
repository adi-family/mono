/**
 * Isolated Fresh ADI Instance Manager for Playwright E2E Tests (pure Node.js APIs).
 *
 * Spawns a real `adi-app` binary against a brand-new temporary `$HOME` directory
 * (`$HOME/.adi/mono`) on an ephemeral `127.0.0.1:<port>` listener, serving the
 * freshly built `dist-primary` via `ADI_PRIMARY_UI_DIST`.
 *
 * Never touches `~/.adi/mono`, `app.adi`, `adi-dns`, or port 8000 / 10080.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const FRONTEND_DIR = resolve(__dirname, "../..");
export const DIST_PRIMARY_DIR = resolve(FRONTEND_DIR, "dist-primary");
export const REPO_ROOT = resolve(FRONTEND_DIR, "../../..");

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function base64Url(input: string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function findFreePort(): Promise<number> {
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

export function resolveAdiAppBinary(explicitBin = ""): string {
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

export type VirtualCliName = "claude" | "agy" | "codex" | "gemini";

const VIRTUAL_CLI_VERSIONS: Record<VirtualCliName, string> = {
  claude: "2.1.0 (Claude Code)",
  agy: "1.5.29",
  codex: "codex-cli 0.160.0",
  gemini: "0.4.0",
};

export interface FreshAdiOptions {
  bin?: string;
  distDir?: string;
  keepDir?: boolean;
  pathEnv?: string;
  /**
   * Control which AI CLI binaries appear installed on this isolated machine via
   * `ADI_SOFTWARE_SEARCH_DIRS`:
   *   - `[]` -> empty machine (zero CLIs detected, ignores host Homebrew/PATH)
   *   - `["claude", "agy"]` -> installs real executable stubs for those CLIs only
   *   - `undefined` -> inherits host software detection
   */
  installedClis?: VirtualCliName[];
  readyTimeoutMs?: number;
}

export interface ApiResult<T = unknown> {
  status: number;
  ok: boolean;
  data: T | null;
  text: string;
}

export interface FreshAdiInstance {
  origin: string;
  port: number;
  homeDir: string;
  storeDir: string;
  bin: string;
  logs: string[];
  api<T = Record<string, unknown>>(path: string, body?: unknown): Promise<ApiResult<T>>;
  seedClaudeLogin(opts?: {
    email?: string;
    organizationType?: string;
    planDisplayName?: string;
  }): Promise<void>;
  /** Seed realistic prior Claude Code session files under `$HOME/.claude/projects/` (simulating an existing user). */
  seedClaudeSessions(opts?: { count?: number; projectDir?: string }): Promise<void>;
  seedCodexLogin(opts?: { email?: string; plan?: string }): Promise<void>;
  /** Seed realistic prior Codex rollout sessions under `$HOME/.codex/sessions/` (simulating an existing user). */
  seedCodexSessions(opts?: { count?: number }): Promise<void>;
  /** Complete a running virtual `codex login --device-auth` background PTY session as if approved in the browser. */
  approveCodexDeviceAuth(opts?: { email?: string; plan?: string }): Promise<void>;
  clearSeededLogins(): Promise<void>;
  /** Install a virtual CLI binary mid-test into the isolated `ADI_SOFTWARE_SEARCH_DIRS` bin dir. */
  installVirtualCli(cli: VirtualCliName): Promise<string>;
  close(): Promise<void>;
}

export async function startFreshAdiInstance(
  options: FreshAdiOptions = {},
): Promise<FreshAdiInstance> {
  const bin = resolveAdiAppBinary(options.bin);
  const distDir = options.distDir || DIST_PRIMARY_DIR;
  if (!existsSync(resolve(distDir, "index.html"))) {
    throw new Error(
      `Missing ${resolve(distDir, "index.html")}. Run \`bun run build:primary\` first.`,
    );
  }

  const homeDir = await mkdtemp(join(tmpdir(), "adi-pw-fresh-"));
  const port = await findFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const logs: string[] = [];

  let virtualBinDir: string | null = null;
  let softwareSearchDirs: string | undefined;
  let testInstallerPath: string | undefined;
  function virtualCliScript(cli: VirtualCliName): string {
    const version = VIRTUAL_CLI_VERSIONS[cli];
    if (cli === "claude") {
      return `#!/bin/sh
if [ "\${1:-}" = "setup-token" ]; then
  echo "Browser didn't open? Use the url below to sign in:"
  echo "https://claude.ai/oauth/authorize?code=true&client_id=playwright-test&state=pw-state-123"
  printf "Paste code here if prompted > "
  IFS= read -r code || true
  if [ -n "$code" ]; then
    echo ""
    echo "Your OAuth token (valid for 1 year):"
    echo "sk-ant-oat01-playwright-captured-oauth-token-0123456789abcdef"
    exit 0
  fi
  echo "No authorization code received." >&2
  exit 1
fi
echo "${version}"
`;
    }
    if (cli === "codex") {
      return `#!/bin/sh
if [ "\${1:-}" = "login" ]; then
  echo "Welcome to Codex!"
  echo "1. Open this link in your browser:"
  echo "   https://auth.openai.com/codex/device"
  echo "2. Enter this one-time code:"
  echo "   WXYZ-4829"
  echo "Waiting for approval..."
  i=0
  while [ "$i" -lt 300 ]; do
    if [ -f "$HOME/.codex-approve-auth.json" ]; then
      mkdir -p "$HOME/.codex"
      mv "$HOME/.codex-approve-auth.json" "$HOME/.codex/auth.json"
      echo "Successfully logged in!"
      exit 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  echo "Device authorization timed out." >&2
  exit 1
fi
echo "${version}"
`;
    }
    if (cli === "agy") {
      return `#!/bin/sh
if [ "\${1:-}" = "login" ]; then
  if [ "\${2:-}" = "--status" ]; then
    if [ -f "$HOME/.agy-auth.txt" ]; then
      email="$(cat "$HOME/.agy-auth.txt")"
      echo "Signed in as $email (Google OAuth)."
      exit 0
    fi
    echo "Not signed in."
    exit 1
  fi
  echo "Open the following URL in your browser to sign in with Google:"
  echo "https://accounts.google.com/o/oauth2/v2/auth?client_id=antigravity-pw&response_type=code&scope=openid+email"
  printf "Paste authorization code: "
  IFS= read -r code || true
  if [ -n "$code" ]; then
    printf '%s\\n' "maya@gmail.com" > "$HOME/.agy-auth.txt"
    echo "Signed in as maya@gmail.com (Google OAuth)."
    exit 0
  fi
  echo "No authorization code received." >&2
  exit 1
fi
echo "${version}"
`;
    }
    return `#!/bin/sh\necho "${version}"\n`;
  }

  async function writeVirtualCli(binDir: string, cli: VirtualCliName): Promise<string> {
    const binPath = join(binDir, cli);
    await writeFile(binPath, virtualCliScript(cli), "utf8");
    await chmod(binPath, 0o755);
    return binPath;
  }

  if (options.installedClis !== undefined) {
    // Always create an isolated directory (even when initially empty) so tests can install CLIs
    // mid-run via `installVirtualCli()` OR via the real `POST /api/software/install` button.
    virtualBinDir = join(homeDir, "virtual-bin");
    await mkdir(virtualBinDir, { recursive: true });
    for (const cli of options.installedClis) {
      await writeVirtualCli(virtualBinDir, cli);
    }
    softwareSearchDirs = virtualBinDir;

    testInstallerPath = join(homeDir, "test-installer.sh");
    const installerScript = `#!/bin/sh
set -eu
cat="$1"
case "$cat" in
  claude-code)
    target="${virtualBinDir}/claude"
    cat <<'CLAUDE_EOF' > "$target"
${virtualCliScript("claude")}CLAUDE_EOF
    chmod 755 "$target"
    echo "Installed $cat at $target"
    ;;
  codex)
    target="${virtualBinDir}/codex"
    cat <<'CODEX_EOF' > "$target"
${virtualCliScript("codex")}CODEX_EOF
    chmod 755 "$target"
    echo "Installed $cat at $target"
    ;;
  antigravity)
    target="${virtualBinDir}/agy"
    cat <<'AGY_EOF' > "$target"
${virtualCliScript("agy")}AGY_EOF
    chmod 755 "$target"
    echo "Installed $cat at $target"
    ;;
  *) echo "unsupported category: $cat" >&2; exit 1 ;;
esac
`;
    await writeFile(testInstallerPath, installerScript, "utf8");
    await chmod(testInstallerPath, 0o755);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    ADI_PRIMARY_UI_DIST: distDir,
    ADI_USAGE_DISABLED: "1",
    NO_COLOR: "1",
    RUST_LOG: process.env.E2E_ADI_LOG || "warn,adi_app=info",
  };
  delete env.ADI_DIR;
  delete env.ADI_FLAVOR;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  delete env.ADI_SOFTWARE_SEARCH_DIRS;
  delete env.ADI_SOFTWARE_TEST_INSTALLER;
  if (softwareSearchDirs !== undefined) {
    env.ADI_SOFTWARE_SEARCH_DIRS = softwareSearchDirs;
  }
  if (testInstallerPath !== undefined) {
    env.ADI_SOFTWARE_TEST_INSTALLER = testInstallerPath;
  }
  if (options.pathEnv !== undefined) {
    env.PATH = options.pathEnv;
  }

  const proc: ChildProcess = spawn(bin, [`127.0.0.1:${port}`], {
    cwd: homeDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const recordChunk = (prefix: string) => (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      if (line.trim()) {
        logs.push(`[${prefix}] ${line}`);
        if (logs.length > 200) logs.shift();
      }
    }
  };
  proc.stdout?.on("data", recordChunk("out"));
  proc.stderr?.on("data", recordChunk("err"));

  const exitedPromise = new Promise<number | null>((done) => {
    proc.once("exit", (code) => done(code));
  });

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      const exited = await Promise.race([
        exitedPromise.then(() => true),
        pause(3000).then(() => false),
      ]);
      if (!exited && proc.exitCode === null) {
        proc.kill("SIGKILL");
        await exitedPromise;
      }
    }
    if (!options.keepDir) {
      await rm(homeDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const deadline = Date.now() + (options.readyTimeoutMs ?? 20_000);
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      await close();
      throw new Error(
        `adi-app exited early with code ${proc.exitCode}.\n${logs.slice(-30).join("\n")}`,
      );
    }
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) {
        lastError = null;
        break;
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await pause(50);
  }
  if (lastError !== null) {
    await close();
    throw new Error(
      `Timed out waiting for fresh adi-app at ${origin} (${String(lastError)}).\n${logs.slice(-20).join("\n")}`,
    );
  }

  async function api<T = Record<string, unknown>>(
    path: string,
    body?: unknown,
  ): Promise<ApiResult<T>> {
    const res = await fetch(`${origin}${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: {
        Origin: origin,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data: T | null = null;
    try {
      data = JSON.parse(text) as T;
    } catch {
      // Non-JSON response.
    }
    return { status: res.status, ok: res.ok, data, text };
  }

  async function seedClaudeLogin({
    email = "ihor@example.com",
    organizationType = "claude_max",
    planDisplayName,
  }: {
    email?: string;
    organizationType?: string;
    planDisplayName?: string;
  } = {}): Promise<void> {
    const oauthAccount = {
      emailAddress: email,
      organizationType,
      ...(planDisplayName ? { planDisplayName } : {}),
    };
    await writeFile(join(homeDir, ".claude.json"), JSON.stringify({ oauthAccount }, null, 2));
  }

  function codexAuthJson(email: string, plan: string): string {
    const header = base64Url(JSON.stringify({ alg: "none", typ: "JWT" }));
    const payload = base64Url(
      JSON.stringify({
        email,
        "https://api.openai.com/auth": { chatgpt_plan_type: plan },
      }),
    );
    return JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: `${header}.${payload}.sig` },
    });
  }

  async function seedClaudeSessions({
    count = 2,
    projectDir = "-Users-dev-existing-app",
  }: {
    count?: number;
    projectDir?: string;
  } = {}): Promise<void> {
    const dir = join(homeDir, ".claude", "projects", projectDir);
    await mkdir(dir, { recursive: true });
    for (let i = 1; i <= count; i++) {
      await writeFile(
        join(dir, `session-${i}.jsonl`),
        JSON.stringify({ type: "user", message: { content: `Existing Claude task ${i}` } }) + "\n",
      );
    }
  }

  async function seedCodexSessions({ count = 1 }: { count?: number } = {}): Promise<void> {
    const dir = join(homeDir, ".codex", "sessions", "2026", "12", "22");
    await mkdir(dir, { recursive: true });
    for (let i = 1; i <= count; i++) {
      await writeFile(
        join(dir, `rollout-2026-12-22-${i}.jsonl`),
        JSON.stringify({ type: "session_meta", id: `codex-session-${i}` }) + "\n",
      );
    }
  }

  async function seedCodexLogin({
    email = "ihor@withadi.dev",
    plan = "plus",
  }: {
    email?: string;
    plan?: string;
  } = {}): Promise<void> {
    const codexDir = join(homeDir, ".codex");
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, "auth.json"), codexAuthJson(email, plan));
  }

  async function approveCodexDeviceAuth({
    email = "sam@company.com",
    plan = "plus",
  }: {
    email?: string;
    plan?: string;
  } = {}): Promise<void> {
    await writeFile(join(homeDir, ".codex-approve-auth.json"), codexAuthJson(email, plan));
  }

  async function clearSeededLogins(): Promise<void> {
    await rm(join(homeDir, ".claude.json"), { force: true }).catch(() => {});
    await rm(join(homeDir, ".codex", "auth.json"), { force: true }).catch(() => {});
    await rm(join(homeDir, ".gemini", "google_accounts.json"), { force: true }).catch(() => {});
  }

  async function installVirtualCli(cli: VirtualCliName): Promise<string> {
    if (!virtualBinDir) {
      throw new Error(
        "installVirtualCli() requires starting the fresh instance with `installedClis` (e.g. `installedClis: []`).",
      );
    }
    return writeVirtualCli(virtualBinDir, cli);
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
    seedClaudeSessions,
    seedCodexLogin,
    seedCodexSessions,
    approveCodexDeviceAuth,
    clearSeededLogins,
    installVirtualCli,
    close,
  };
}
