import { appApiBase } from "../app-api";
import { readSaved, writeSaved, type Saved } from "../saved-results";
import type { VoiceEngine } from "./types";
import { array, fromSaved, object, request, text, type JsonObject } from "./wire";

const savedVoiceKey = "adi.chat.voice.v1";

type Voice = { engines: VoiceEngine[]; default_engine: string };

function voiceOf(data: JsonObject): Voice {
  return {
    engines: array(data.engines).map((value) => {
      const item = object(value);
      return {
        id: text(item.id),
        label: text(item.label),
        ready: item.ready === true,
        in_browser: item.in_browser === true,
        detail: text(item.detail),
      };
    }),
    default_engine: text(data.default_engine) || "browser",
  };
}

export async function getVoice(): Promise<Voice> {
  const voice = voiceOf(await request("/voice"));
  writeSaved(savedVoiceKey, voice);
  return voice;
}

export function savedVoice(storage?: Storage): Saved<Voice> | undefined {
  return readSaved(savedVoiceKey, fromSaved(voiceOf), storage);
}

export async function transcribeAudio(
  audio: Blob,
  engine: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(
    `${appApiBase()}/voice/transcribe?engine=${encodeURIComponent(engine)}`,
    {
      method: "POST",
      headers: { "Content-Type": audio.type || "audio/webm" },
      body: audio,
      signal,
    },
  );
  const data = await response.json();
  if (!response.ok || data.ok === false)
    throw new Error(data.error || "Could not transcribe this recording.");
  if (typeof data.text !== "string") throw new Error("The app returned an invalid transcript.");
  return data.text;
}
