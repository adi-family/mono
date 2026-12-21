import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AUDIO_RATE_16K_FLAG,
  AUDIO_RATE_24K_FLAG,
  AUDIO_SAMPLE_RATE,
  AUDIO_SAMPLE_RATE_24K,
  MEDIA_KIND_AUDIO,
  MEDIA_KIND_VIDEO,
  audioSampleRateFromFlag,
  callRoomKeyForConversation,
  callRoomKeyForCustomChat,
  callSourceFromHref,
  callTargetKey,
  int16BytesToFloat32,
  packOutboundMediaFrame,
  parseActiveCallsResponse,
  unpackInboundMediaFrame,
} from "./call-protocol";

describe("call-protocol", () => {
  it("normalizes conversation room keys identically across host and remote viewers", () => {
    assert.equal(callRoomKeyForCustomChat("cc-123"), "custom:cc-123");
    assert.equal(
      callRoomKeyForConversation({ agent: "adi-agent", runId: "run-9" }),
      "chat:adi-agent:run-9",
    );
    assert.equal(
      callRoomKeyForConversation({
        agent: "ihor-base",
        runId: "run-9",
        source: "hetzner-nosh",
      }),
      "chat:ihor-base:run-9",
    );
    // Scoped target keys keep identical room keys on different machines distinct in UI maps.
    assert.equal(callTargetKey("chat:ihor-base:run-9"), "local::chat:ihor-base:run-9");
    assert.equal(
      callTargetKey("chat:ihor-base:run-9", "hetzner-nosh"),
      "hetzner-nosh::chat:ihor-base:run-9",
    );
    assert.equal(callSourceFromHref("/chats/run-9?node=hetzner-nosh"), "hetzner-nosh");
    assert.equal(callSourceFromHref("/chats/run-9"), undefined);
  });

  it("maps audio rate flags and rejects unknown rates", () => {
    assert.equal(audioSampleRateFromFlag(AUDIO_RATE_16K_FLAG), AUDIO_SAMPLE_RATE);
    assert.equal(audioSampleRateFromFlag(AUDIO_RATE_24K_FLAG), AUDIO_SAMPLE_RATE_24K);
    assert.equal(audioSampleRateFromFlag(0), null);
    assert.equal(audioSampleRateFromFlag(3), null);
  });

  it("packs outbound and unpacks server-tagged inbound media frames while rejecting empty payloads", () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const outbound = packOutboundMediaFrame(MEDIA_KIND_AUDIO, AUDIO_RATE_16K_FLAG, payload);
    assert.deepEqual(Array.from(outbound), [1, 1, 1, 2, 3, 4]);

    // Simulate server prepending big-endian slot 0x0105 (261).
    const inbound = new Uint8Array([MEDIA_KIND_VIDEO, 2, 0x01, 0x05, 9, 8, 7]);
    const unpacked = unpackInboundMediaFrame(inbound);
    assert.ok(unpacked);
    assert.equal(unpacked.kind, MEDIA_KIND_VIDEO);
    assert.equal(unpacked.flags, 2);
    assert.equal(unpacked.senderSlot, 261);
    assert.deepEqual(Array.from(unpacked.payload), [9, 8, 7]);

    assert.equal(unpackInboundMediaFrame(new Uint8Array([99, 0, 0, 1, 5])), null);
    assert.equal(unpackInboundMediaFrame(new Uint8Array([MEDIA_KIND_AUDIO, 1, 0, 1])), null);
  });

  it("decodes Int16LE PCM bytes to Float32 accurately", () => {
    const pcm = new Int16Array([-32768, -16384, 0, 16384, 32767]);
    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const decoded = int16BytesToFloat32(bytes);
    assert.equal(decoded.length, 5);
    assert.ok(Math.abs(decoded[0] - -1.0) < 1e-4);
    assert.ok(Math.abs(decoded[1] - -0.5) < 1e-4);
    assert.equal(decoded[2], 0);
    assert.ok(Math.abs(decoded[3] - 0.5) < 1e-3);
    assert.ok(Math.abs(decoded[4] - 1.0) < 1e-4);
  });

  it("parses active calls wire responses defensively", () => {
    assert.deepEqual(parseActiveCallsResponse(null), []);
    assert.deepEqual(
      parseActiveCallsResponse({ rooms: [{ room: "custom:1", participants: [] }, {}] }),
      [{ room: "custom:1", participants: [] }],
    );
  });
});
