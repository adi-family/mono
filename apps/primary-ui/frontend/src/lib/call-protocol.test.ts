import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AUDIO_RATE_16K_FLAG,
  MEDIA_KIND_AUDIO,
  MEDIA_KIND_VIDEO,
  callRoomKeyForConversation,
  callRoomKeyForCustomChat,
  float32ToInt16Pcm,
  int16BytesToFloat32,
  packOutboundMediaFrame,
  unpackInboundMediaFrame,
} from "./call-protocol";

describe("call-protocol", () => {
  it("builds stable room keys for custom and single chats", () => {
    assert.equal(callRoomKeyForCustomChat("cc-123"), "custom:cc-123");
    assert.equal(
      callRoomKeyForConversation({ agent: "adi-agent", runId: "run-9" }),
      "chat:local:adi-agent:run-9",
    );
    assert.equal(
      callRoomKeyForConversation({
        agent: "ihor-base",
        runId: "run-9",
        source: "hetzner-nosh",
      }),
      "chat:hetzner-nosh:ihor-base:run-9",
    );
  });

  it("packs outbound and unpacks server-tagged inbound media frames", () => {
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
    assert.equal(unpackInboundMediaFrame(new Uint8Array([99, 0, 0, 1])), null);
  });

  it("resamples Float32 audio to Int16LE PCM and round-trips cleanly", () => {
    const input = new Float32Array(480);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((i / 480) * Math.PI * 2) * 0.5;
    }
    const { pcm, rms } = float32ToInt16Pcm(input, 48_000, 16_000);
    assert.equal(pcm.length, 160);
    assert.ok(rms > 0.3 && rms < 0.4);

    const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const decoded = int16BytesToFloat32(bytes);
    assert.equal(decoded.length, 160);
    assert.ok(Math.abs(decoded[40] - 0.5) < 0.02);
  });
});
