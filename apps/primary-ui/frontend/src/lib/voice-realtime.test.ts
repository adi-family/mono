import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LEGACY_VOICE_AGENT_ID,
  buildCommitToolAck,
  parseLiveDataChannelEvent,
  parseProviderError,
  renderRoomMessagesContext,
  renderTurnsContext,
  resolveVoiceChoice,
  voiceAgentStorageId,
} from "./voice-realtime";
import type { AgentTurn, VoiceState } from "./app-chat";

const sampleVoice: VoiceState = {
  engines: [
    { id: "browser", label: "Browser", ready: true, in_browser: true, detail: "Built in" },
    { id: "openai", label: "OpenAI", ready: true, in_browser: false, detail: "gpt-4o-transcribe" },
  ],
  default_engine: "openai",
  agents: [
    {
      id: "openai",
      label: "OpenAI Live",
      ready: true,
      model: "gpt-realtime",
      detail: "gpt-realtime — talks with you, then sends",
    },
    {
      id: "gemini",
      label: "Gemini Live",
      ready: true,
      model: "gemini-live-1",
      detail: "gemini-live-1 — talks with you, then sends",
    },
    {
      id: "elevenlabs",
      label: "ElevenLabs Live",
      ready: true,
      model: "convai",
      detail: "convai — talks with you, then sends",
    },
  ],
  default_agent: "openai",
};

describe("resolveVoiceChoice", () => {
  it("defaults to the server's default live agent in a chat when nothing is stored", () => {
    const choice = resolveVoiceChoice(sampleVoice, "", true);
    assert.equal(choice?.kind, "agent");
    if (choice?.kind === "agent") {
      assert.equal(choice.agent.id, "openai");
      assert.equal(choice.storageId, "agent:openai");
    }
  });

  it("picks Gemini Live or ElevenLabs Live when stored", () => {
    const gemini = resolveVoiceChoice(sampleVoice, voiceAgentStorageId("gemini"), true);
    assert.equal(gemini?.kind, "agent");
    if (gemini?.kind === "agent") assert.equal(gemini.agent.id, "gemini");

    const eleven = resolveVoiceChoice(sampleVoice, voiceAgentStorageId("elevenlabs"), true);
    assert.equal(eleven?.kind, "agent");
    if (eleven?.kind === "agent") assert.equal(eleven.agent.id, "elevenlabs");
  });

  it("falls back to Gemini Live when only Gemini is configured and legacy 'agent' is stored", () => {
    const geminiOnly: VoiceState = {
      ...sampleVoice,
      agents: [
        { ...sampleVoice.agents[0], ready: false },
        { ...sampleVoice.agents[1], ready: true },
        { ...sampleVoice.agents[2], ready: false },
      ],
      default_agent: "gemini",
    };
    const choice = resolveVoiceChoice(geminiOnly, LEGACY_VOICE_AGENT_ID, true);
    assert.equal(choice?.kind, "agent");
    if (choice?.kind === "agent") {
      assert.equal(choice.agent.id, "gemini");
    }
  });

  it("falls back to dictation when chat is unavailable even if a live agent was stored", () => {
    const choice = resolveVoiceChoice(sampleVoice, voiceAgentStorageId("gemini"), false);
    assert.equal(choice?.kind, "engine");
    if (choice?.kind === "engine") {
      assert.equal(choice.engine.id, "openai");
    }
  });
});

describe("parseLiveDataChannelEvent across all providers", () => {
  it("parses OpenAI Realtime and xAI Grok Voice events", () => {
    const argsDone = parseLiveDataChannelEvent(
      "openai",
      JSON.stringify({
        type: "response.function_call_arguments.done",
        name: "commit_reply",
        arguments: JSON.stringify({ text: "Ship it now." }),
      }),
    );
    assert.equal(argsDone.commitText, "Ship it now.");

    const xaiAudio = parseLiveDataChannelEvent(
      "xai",
      JSON.stringify({ type: "response.output_audio.delta", delta: "AAAA" }),
    );
    assert.equal(xaiAudio.audioBase64, "AAAA");

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "xai",
        JSON.stringify({ type: "input_audio_buffer.speech_started" }),
      ),
      { interruptAudio: true },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent("xai", JSON.stringify({ type: "session.updated" })),
      { sessionUpdated: true },
    );
  });

  it("parses Gemini Live and Gemini Live Duplex events", () => {
    assert.deepEqual(
      parseLiveDataChannelEvent(
        "gemini-duplex",
        JSON.stringify({ event_type: "interaction.connected" }),
      ),
      { connected: true },
    );

    const fnCall = parseLiveDataChannelEvent(
      "gemini",
      JSON.stringify({
        event_type: "function_call",
        call_id: "call_42",
        name: "commit_reply",
        arguments: { text: "Please run the tests." },
      }),
    );
    assert.deepEqual(fnCall, { commitText: "Please run the tests.", callId: "call_42" });

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "gemini",
        JSON.stringify({ event_type: "error", error: { message: "Quota exceeded" } }),
      ),
      { errorMessage: "Quota exceeded" },
    );
  });

  it("parses ElevenLabs Live metadata, audio, ping, interruption, and client_tool_call", () => {
    assert.deepEqual(
      parseLiveDataChannelEvent(
        "elevenlabs",
        JSON.stringify({
          type: "conversation_initiation_metadata",
          conversation_initiation_metadata_event: { agent_output_audio_format: "pcm_24000" },
        }),
      ),
      { connected: true, outputSampleRate: 24_000 },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "elevenlabs",
        JSON.stringify({ type: "audio", audio_event: { audio_base_64: "AQID" } }),
      ),
      { audioBase64: "AQID" },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "elevenlabs",
        JSON.stringify({ type: "ping", ping_event: { event_id: 77 } }),
      ),
      { pongEventId: 77 },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent("elevenlabs", JSON.stringify({ type: "interruption" })),
      { interruptAudio: true },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "elevenlabs",
        JSON.stringify({
          type: "client_tool_call",
          client_tool_call: {
            tool_call_id: "el_9",
            tool_name: "commit_reply",
            parameters: { text: "Approve PR #12" },
          },
        }),
      ),
      { commitText: "Approve PR #12", callId: "el_9" },
    );
  });

  it("parses Deepgram Voice Agent barge-in, FunctionCallRequest, and Error", () => {
    assert.deepEqual(
      parseLiveDataChannelEvent("deepgram", JSON.stringify({ type: "UserStartedSpeaking" })),
      { interruptAudio: true },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "deepgram",
        JSON.stringify({
          type: "FunctionCallRequest",
          functions: [
            {
              id: "dg_1",
              name: "commit_reply",
              arguments: JSON.stringify({ text: "Deploy to staging." }),
              client_side: true,
            },
          ],
        }),
      ),
      { commitText: "Deploy to staging.", callId: "dg_1" },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "deepgram",
        JSON.stringify({ type: "Error", description: "Invalid token" }),
      ),
      { errorMessage: "Invalid token" },
    );
  });

  it("parses Ultravox Live playback_clear_buffer and client_tool_invocation", () => {
    assert.deepEqual(
      parseLiveDataChannelEvent("ultravox", JSON.stringify({ type: "playback_clear_buffer" })),
      { interruptAudio: true },
    );

    assert.deepEqual(
      parseLiveDataChannelEvent(
        "ultravox",
        JSON.stringify({
          type: "client_tool_invocation",
          invocationId: "uv_5",
          toolName: "commit_reply",
          parameters: { text: "Looks great!" },
        }),
      ),
      { commitText: "Looks great!", callId: "uv_5" },
    );
  });

  it("builds provider-specific commit_reply acks", () => {
    assert.equal(JSON.parse(buildCommitToolAck("gemini", "g1")!).event_type, "function_result");
    assert.equal(JSON.parse(buildCommitToolAck("elevenlabs", "e1")!).type, "client_tool_result");
    assert.equal(JSON.parse(buildCommitToolAck("deepgram", "d1")!).type, "FunctionCallResponse");
    assert.equal(JSON.parse(buildCommitToolAck("ultravox", "u1")!).invocationId, "u1");
    assert.equal(buildCommitToolAck("openai", "o1"), null);
  });
});

describe("parseProviderError and context rendering", () => {
  it("parses Google and OpenAI JSON error bodies", () => {
    assert.deepEqual(
      parseProviderError(
        JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Rate limit hit" } }),
      ),
      { code: "RESOURCE_EXHAUSTED", message: "Rate limit hit" },
    );
    assert.deepEqual(
      parseProviderError(
        JSON.stringify({ error: { code: "insufficient_quota", message: "No credits left" } }),
      ),
      { code: "insufficient_quota", message: "No credits left" },
    );
  });

  it("renders recent non-queued turns and room messages", () => {
    const turns: AgentTurn[] = [
      {
        role: "user",
        text: "Hi",
        seq: 1,
        at: 1,
        pending: false,
        queued: false,
        images: [],
        steps: [],
      },
      {
        role: "assistant",
        text: "Hello!",
        seq: 2,
        at: 2,
        pending: false,
        queued: false,
        images: [],
        steps: [],
      },
      {
        role: "user",
        text: "Queued",
        seq: 3,
        at: 3,
        pending: false,
        queued: true,
        images: [],
        steps: [],
      },
    ];
    assert.equal(renderTurnsContext(turns), "User: Hi\n\nAssistant: Hello!");
    assert.equal(
      renderRoomMessagesContext([
        { sender_label: "Alex", text: "Ready?" },
        { sender_label: "Bot", text: "Yes" },
      ]),
      "Alex: Ready?\n\nBot: Yes",
    );
  });
});
