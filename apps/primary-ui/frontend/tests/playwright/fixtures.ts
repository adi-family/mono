import { expect, test as base } from "@playwright/test";

import { createPlatformFixture } from "../e2e/fixtures.mjs";
import { startFreshAdiInstance, type FreshAdiInstance, type FreshAdiOptions } from "./adi-instance";
import { startDistStaticServer, type StaticServerHandle } from "./static-server";

export type PersonaName =
  "freshWithClis" | "freshWithBackends" | "freshApiOnly" | "configuredMachine";

export interface MockAdiHandle {
  origin: string;
  state: {
    savedCalls: Array<{ path: string; body: Record<string, unknown> }>;
    secrets: Array<Record<string, unknown>>;
    agents: Array<Record<string, unknown>>;
    llmBackends: Array<Record<string, unknown>>;
  };
}

type TestFixtures = {
  /** Fresh isolated `adi-app` server with its own temporary `$HOME/.adi/mono` store. */
  freshAdi: FreshAdiInstance;
  /** Spawn one or more custom isolated `adi-app` instances (e.g. specific `installedClis`) with automatic cleanup. */
  startAdi: (options?: FreshAdiOptions) => Promise<FreshAdiInstance>;
  /** Route `/api/**` to a deterministic in-memory persona fixture served against `dist-primary`. */
  usePersona: (
    persona: PersonaName,
    options?: { latencyMs?: number; mutate?: (state: MockAdiHandle["state"]) => void },
  ) => Promise<MockAdiHandle>;
  /** Shared per-test flag set when an isolated instance is intentionally shutting down. */
  instanceShuttingDown: { value: boolean };
  /** Automatically fails tests on uncaught exceptions, console.error, or HTTP 5xx responses. */
  errorGuard: void;
};

type WorkerFixtures = {
  distServer: StaticServerHandle;
};

export const test = base.extend<TestFixtures, WorkerFixtures>({
  distServer: [
    async ({}, use) => {
      const server = await startDistStaticServer();
      try {
        await use(server);
      } finally {
        await server.close();
      }
    },
    { scope: "worker" },
  ],

  instanceShuttingDown: async ({}, use) => {
    await use({ value: false });
  },

  freshAdi: async ({ instanceShuttingDown }, use) => {
    const instance = await startFreshAdiInstance();
    try {
      await use(instance);
    } finally {
      instanceShuttingDown.value = true;
      await instance.close();
    }
  },

  startAdi: async ({ instanceShuttingDown }, use) => {
    const instances: FreshAdiInstance[] = [];
    try {
      await use(async (options = {}) => {
        const inst = await startFreshAdiInstance(options);
        instances.push(inst);
        return inst;
      });
    } finally {
      instanceShuttingDown.value = true;
      await Promise.all(instances.map((inst) => inst.close()));
    }
  },

  usePersona: async ({ page, distServer }, use) => {
    await use(async (persona, options = {}) => {
      const fixture = createPlatformFixture({
        persona,
        latencyMs: options.latencyMs ?? 10,
      });
      if (options.mutate) {
        options.mutate(fixture.state as unknown as MockAdiHandle["state"]);
      }

      await page.unroute("**/api/**");
      await page.route("**/api/**", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const nativePath = url.pathname.startsWith("/api/v2/")
          ? `/api/${url.pathname.slice("/api/v2/".length)}`
          : url.pathname;
        const answer = await fixture.handler({
          method: req.method(),
          path: url.pathname,
          nativePath,
          url,
          request: {
            postData: req.postData() ?? undefined,
          },
        });
        if (!answer) {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: answer.status ?? 200,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify(answer.data ?? {}),
        });
      });

      return {
        origin: distServer.origin,
        state: fixture.state as unknown as MockAdiHandle["state"],
      };
    });
  },

  errorGuard: [
    async ({ page, instanceShuttingDown }, use) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      const serverErrors: string[] = [];

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          const text = msg.text();
          if (
            instanceShuttingDown.value &&
            /ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_EMPTY_RESPONSE|ERR_ABORTED|Failed to fetch|503 \(Offline\)/i.test(
              text,
            )
          ) {
            return;
          }
          // Ignore expected WebSocket close noise in mocked fixture mode.
          if (!/WebSocket connection to .*\/api\/ws/i.test(text)) {
            consoleErrors.push(text);
          }
        }
      });
      page.on("response", (res) => {
        if (!instanceShuttingDown.value && res.status() >= 500 && res.url().includes("/api/")) {
          serverErrors.push(`${res.request().method()} ${res.url()} -> ${res.status()}`);
        }
      });

      await use();

      expect(pageErrors, "uncaught page errors").toEqual([]);
      expect(consoleErrors, "console errors").toEqual([]);
      expect(serverErrors, "HTTP 5xx API responses").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
