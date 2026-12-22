import assert from "node:assert/strict";
import test from "node:test";

import {
  agentReportsModeOf,
  describeAgentReportsEnvOverride,
  describeEnvOverride,
  forgetUsageEvents,
  loadUsageEvents,
  toggleUsageEvents,
  updateAgentReports,
  usageEventsKey,
  type UsageEventsState,
} from "./usage-events";

const sampleState: UsageEventsState = {
  enabled: true,
  persisted: true,
  env_override: null,
  install_id: "inst_0123456789abcdef",
};

test("usageEventsKey is a stable local query key", () => {
  assert.deepEqual(usageEventsKey, ["settings-usage-events"]);
});

test("describeEnvOverride formats override explanation when set", () => {
  assert.equal(describeEnvOverride(sampleState), null);
  assert.match(
    describeEnvOverride({
      enabled: false,
      persisted: true,
      env_override: "DO_NOT_TRACK",
      install_id: null,
    }) ?? "",
    /DO_NOT_TRACK.*currently off/,
  );
  assert.match(
    describeEnvOverride({
      enabled: true,
      persisted: false,
      env_override: "ADI_ANALYTICS",
      install_id: "inst_1",
    }) ?? "",
    /ADI_ANALYTICS.*currently on/,
  );
});

test("usage-events API functions call exact local endpoints and payloads", async () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify(sampleState), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    assert.deepEqual(await loadUsageEvents(), sampleState);
    await toggleUsageEvents(false);
    await toggleUsageEvents(true);
    await updateAgentReports({ mode: "disabled" });
    await updateAgentReports({ confirm: true });
    await forgetUsageEvents();

    assert.deepEqual(calls, [
      { url: "/api/app/usage-events", method: "GET", body: undefined },
      { url: "/api/app/usage-events/toggle", method: "POST", body: { enabled: false } },
      { url: "/api/app/usage-events/toggle", method: "POST", body: { enabled: true } },
      { url: "/api/app/usage-events/agent-reports", method: "POST", body: { mode: "disabled" } },
      { url: "/api/app/usage-events/agent-reports", method: "POST", body: { confirm: true } },
      { url: "/api/app/usage-events/forget", method: "POST", body: {} },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("agentReportsModeOf and describeAgentReportsEnvOverride reflect persisted and env states", () => {
  assert.equal(agentReportsModeOf(sampleState), "inherit");
  assert.equal(agentReportsModeOf({ ...sampleState, agent_reports_persisted: true }), "enabled");
  assert.equal(agentReportsModeOf({ ...sampleState, agent_reports_persisted: false }), "disabled");
  assert.equal(describeAgentReportsEnvOverride(sampleState), null);
  assert.match(
    describeAgentReportsEnvOverride({
      ...sampleState,
      agent_reports_enabled: false,
      agent_reports_env_override: "ADI_AGENT_REPORTS",
    }) ?? "",
    /ADI_AGENT_REPORTS.*currently off/,
  );
});
