import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  deliveryChannelOf,
  deviceMessagingConfigOf,
  escalationOf,
  presetOf,
} from "./escalations";

describe("escalations parsers", () => {
  it("parses open and resolved escalations", () => {
    const esc = escalationOf({
      id: "esc-1750000000000-0001",
      status: "resolved",
      recipient: "Ihor",
      title: "Approve prod deploy",
      message: "Deploy v2.5?",
      criteria: "Explicit yes/no",
      handler_agent: "sdlc-deployer",
      chat_room_id: "esc-1750000000000-0001",
      resolution_outcome: "approved",
      resolution_summary: "Approved for 02:00 UTC",
      resolution_payload: { approved: true, window: "02:00 UTC" },
      created_at: 1000,
      updated_at: 2000,
      resolved_at: 2000,
    });
    assert.equal(esc.id, "esc-1750000000000-0001");
    assert.equal(esc.status, "resolved");
    assert.equal(esc.resolution_outcome, "approved");
    assert.deepEqual(esc.resolution_payload, { approved: true, window: "02:00 UTC" });
  });

  it("parses device messaging config with adi, preset, and script channels", () => {
    const cfg = deviceMessagingConfigOf({
      device: "igors-macbook-pro",
      updated_at: 12345,
      channels: [
        { id: "adi", name: "ADI Chat", enabled: false, kind: "adi" },
        {
          id: "tg-main",
          name: "Telegram",
          enabled: true,
          kind: "preset",
          preset_id: "telegram-bot",
          settings: { chat_id: "12345" },
        },
        {
          id: "custom-sh",
          name: "Custom",
          enabled: true,
          kind: "script",
          runtime: "sh",
          code: "echo ok",
          settings: {},
          timeout_ms: 5000,
        },
      ],
    });
    assert.equal(cfg.device, "igors-macbook-pro");
    assert.deepEqual(cfg.channels[0], {
      id: "adi",
      name: "ADI Chat",
      enabled: true,
      kind: "adi",
    });
    assert.equal(cfg.channels[1]?.kind, "preset");
    if (cfg.channels[1]?.kind === "preset") {
      assert.equal(cfg.channels[1].preset_id, "telegram-bot");
      assert.deepEqual(cfg.channels[1].settings, { chat_id: "12345" });
    }
    assert.equal(cfg.channels[2]?.kind, "script");
    if (cfg.channels[2]?.kind === "script") {
      assert.equal(cfg.channels[2].runtime, "sh");
      assert.equal(cfg.channels[2].code, "echo ok");
      assert.equal(cfg.channels[2].timeout_ms, 5000);
    }
  });

  it("parses presets and falls back to adi for built-in channel", () => {
    const preset = presetOf({
      id: "webhook",
      label: "Generic HTTP Webhook",
      description: "POST JSON",
      runtime: "typescript",
      fields: [{ key: "url", label: "URL", hint: "Target", default: "", required: true }],
      code: "console.log('ok')",
    });
    assert.equal(preset.fields[0]?.required, true);

    const fallback = deliveryChannelOf({ id: "adi", name: "ADI", kind: "adi" });
    assert.equal(fallback.enabled, true);
  });
});
