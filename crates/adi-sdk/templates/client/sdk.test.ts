import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdiApiError, createClient, trigger } from "./index.ts";

describe("@adi/sdk HTTP client", () => {
  const received: Array<{ method: string; path: string; body: unknown }> = [];
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const text = await req.text();
        const body = text ? JSON.parse(text) : undefined;
        received.push({ method: req.method, path: url.pathname + url.search, body });

        if (url.pathname === "/api/events/emit") {
          return Response.json({ ok: true, event: body.name });
        }
        if (url.pathname === "/api/agents") {
          return Response.json({ agents: [{ name: "triage-bot" }, { name: "writer" }] });
        }
        if (url.pathname === "/api/agents/run") {
          return Response.json({ run_id: "run-123", agent: body.name });
        }
        if (url.pathname === "/api/tasks/create") {
          return Response.json({ id: "task-1", title: body.title });
        }
        if (url.pathname === "/api/knowledge/search") {
          return Response.json({ hits: [{ id: "n1", title: "Sentry guide" }] });
        }
        if (url.pathname === "/api/secrets/reveal") {
          if (body.name === "MISSING_SECRET") {
            return new Response("no such secret", { status: 404 });
          }
          return Response.json({ name: body.name, value: "super-secret-value" });
        }
        if (url.pathname === "/api/projects") {
          return Response.json([{ id: "alpha" }]);
        }
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
  });

  test("events.emit stringifies object payloads", async () => {
    const sdk = createClient({ baseUrl, noCliFallback: true });
    const res = await sdk.events.emit("sentry.issue.created", { title: "Boom" });
    expect(res).toEqual({ ok: true, event: "sentry.issue.created" });
    const last = received.at(-1);
    expect(last?.path).toBe("/api/events/emit");
    expect(last?.body).toEqual({
      name: "sentry.issue.created",
      payload: JSON.stringify({ title: "Boom" }),
    });
  });

  test("agents.list, agents.get, and agents.run", async () => {
    const sdk = createClient({ baseUrl, noCliFallback: true });
    const bot = await sdk.agents.get("triage-bot");
    expect(bot).toEqual({ name: "triage-bot" });
    expect(await sdk.agents.get("does-not-exist")).toBeNull();

    const run = await sdk.agents.run("triage-bot", { message: "Investigate #42" });
    expect(run).toEqual({ run_id: "run-123", agent: "triage-bot" });
  });

  test("tasks.create, knowledge.search, projects.list", async () => {
    const sdk = createClient({ baseUrl, noCliFallback: true });
    expect(await sdk.tasks.create({ title: "Fix bug", project: "alpha" })).toEqual({
      id: "task-1",
      title: "Fix bug",
    });
    expect(await sdk.knowledge.search("sentry", { limit: 5 })).toEqual({
      hits: [{ id: "n1", title: "Sentry guide" }],
    });
    expect(await sdk.projects.list()).toEqual([{ id: "alpha" }]);
  });

  test("secrets.get checks env first, reveals via API, and returns null on 404", async () => {
    const sdk = createClient({ baseUrl, noCliFallback: true });
    process.env.TEST_SDK_ENV_SECRET = "from-env";
    try {
      expect(await sdk.secrets.get("TEST_SDK_ENV_SECRET")).toBe("from-env");
      expect(await sdk.secrets.get("TEST_SDK_ENV_SECRET", { envFirst: false })).toBe(
        "super-secret-value",
      );
      expect(await sdk.secrets.get("MISSING_SECRET")).toBeNull();
    } finally {
      delete process.env.TEST_SDK_ENV_SECRET;
    }
  });

  test("HTTP 4xx/5xx throws AdiApiError without falling back to CLI", async () => {
    const sdk = createClient({ baseUrl, cliBin: "/nonexistent/adi-mono" });
    await expect(sdk.request("GET", "/api/does-not-exist")).rejects.toBeInstanceOf(AdiApiError);
  });
});

describe("@adi/sdk CLI fallback", () => {
  test("falls back to adi-mono CLI when control panel is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adi-sdk-cli-fallback-"));
    const fakeBin = join(dir, "adi-mono");
    const argsFile = join(dir, "args.txt");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > "${argsFile}"`,
        'if [ "$1" = "projects" ]; then',
        `  echo '[{"id":"from-cli"}]'`,
        "fi",
        "",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    try {
      const sdk = createClient({
        baseUrl: "http://127.0.0.1:1",
        cliBin: fakeBin,
        timeoutMs: 500,
      });
      const projects = await sdk.projects.list();
      expect(projects).toEqual([{ id: "from-cli" }]);

      const emitted = await sdk.events.emit("sentry.issue.created", { id: 7 });
      expect(emitted).toEqual({ ok: true, event: "sentry.issue.created" });
      const recorded = await Bun.file(argsFile).text();
      expect(recorded).toContain('events\nemit\nsentry.issue.created\n--payload\n{"id":7}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("@adi/sdk trigger helpers", () => {
  test("reads payload, headers, extras, and verifies HMAC signatures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adi-sdk-trigger-"));
    const payloadPath = join(dir, "payload.json");
    const headersPath = join(dir, "headers.json");
    const body = JSON.stringify({ action: "created", data: { issue: { title: "NPE" } } });
    const secret = "top-secret-key";
    const sig = createHmac("sha256", secret).update(body).digest("hex");

    writeFileSync(payloadPath, body);
    writeFileSync(
      headersPath,
      JSON.stringify({
        "Sentry-Hook-Signature": sig,
        "Sentry-Hook-Resource": "issue",
      }),
    );

    const prev = {
      ADI_TRIGGER: process.env.ADI_TRIGGER,
      ADI_TRIGGER_KIND: process.env.ADI_TRIGGER_KIND,
      ADI_PAYLOAD_FILE: process.env.ADI_PAYLOAD_FILE,
      ADI_HEADERS_FILE: process.env.ADI_HEADERS_FILE,
      ADI_EMIT_EVENTS: process.env.ADI_EMIT_EVENTS,
      ADI_AGENT: process.env.ADI_AGENT,
    };

    process.env.ADI_TRIGGER = "sentry-webhook";
    process.env.ADI_TRIGGER_KIND = "webhook";
    process.env.ADI_PAYLOAD_FILE = payloadPath;
    process.env.ADI_HEADERS_FILE = headersPath;
    process.env.ADI_EMIT_EVENTS = "true";
    process.env.ADI_AGENT = "triage-bot";

    try {
      expect(trigger.name).toBe("sentry-webhook");
      expect(trigger.kind).toBe("webhook");
      expect(trigger.hasPayload()).toBe(true);
      expect(trigger.extra("agent")).toBe("triage-bot");
      expect(trigger.extraBool("emit_events", false)).toBe(true);
      expect(await trigger.header("sentry-hook-resource")).toBe("issue");

      const raw = await trigger.rawPayload();
      const headerSig = await trigger.header("sentry-hook-signature");
      expect(trigger.verifyHmac({ secret, signature: headerSig, payload: raw })).toBe(true);
      expect(
        trigger.verifyHmac({
          secret,
          signature: `sha256=${sig}`,
          payload: raw,
          prefix: "sha256=",
        }),
      ).toBe(true);
      expect(trigger.verifyHmac({ secret: "wrong", signature: headerSig, payload: raw })).toBe(
        false,
      );

      const parsed = await trigger.json<{ action: string }>();
      expect(parsed.action).toBe("created");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
