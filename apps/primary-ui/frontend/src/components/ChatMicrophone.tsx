import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, LoaderCircle, Mic, Radio, Square } from "lucide-react";
import { Button, stringStorageCodec, useLocalStorageState } from "@design-system/ui";
import { getVoice, savedVoice, transcribeAudio } from "../lib/app-chat";
import { chatQueryKeys } from "../lib/app-chat-queries";
import {
  resolveVoiceChoice,
  startRealtimeVoiceCall,
  voiceAgentStorageId,
  type RealtimeCallHandle,
} from "../lib/voice-realtime";

type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((event: {
        resultIndex: number;
        results: {
          length: number;
          [index: number]: { isFinal: boolean; [index: number]: { transcript: string } };
        };
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

/**
 * A recording is stopped at this size. The server takes no more than 8 MiB (`MAX_CLIP` in
 * adi-webapp-api's voice.rs), and a recorder still hands over the second it was in when stopped.
 */
const clipLimit = 7.5 * 1024 * 1024;

/** A finished recording and the server engine it goes to. */
interface Clip {
  audio: Blob;
  engine: string;
  limitReached: boolean;
}

export interface ChatMicrophoneLiveChat {
  agent?: string;
  context?: () => string;
  /** Sends what was said. If it rejects, the text goes to `onText` instead. */
  onCommit: (text: string) => void | Promise<void>;
}

/**
 * Composer microphone supporting both dictation (browser recognition or record-and-transcribe)
 * and real-time voice agents (OpenAI Live and Gemini Live over WebRTC).
 */
export function ChatMicrophone({
  onText,
  chat,
  disabledReason = "",
  onBusyChange,
}: {
  onText: (text: string) => void;
  chat?: ChatMicrophoneLiveChat;
  disabledReason?: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const voice = useQuery({
    queryKey: chatQueryKeys.voice,
    queryFn: getVoice,
    staleTime: 60_000,
    retry: false,
    initialData: () => savedVoice()?.data,
    initialDataUpdatedAt: () => savedVoice()?.savedAt,
  });
  const [engine, setEngine] = useLocalStorageState("adi.voice.engine.v1", "", stringStorageCodec);
  const [state, setState] = useState<"idle" | "opening" | "recording" | "transcribing" | "live">(
    "idle",
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /**
   * The last recording that could not be transcribed, and why. It is the only copy of what was
   * said, so it stays until text arrives: its own, or that of a later dictation.
   */
  const [failed, setFailed] = useState<(Clip & { reason: string }) | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const live = useRef<{
    recognition?: Recognition;
    recorder?: MediaRecorder;
    stream?: MediaStream;
    controller?: AbortController;
    realtime?: RealtimeCallHandle;
    cancelled: boolean;
  }>({ cancelled: false });
  const currentOnText = useRef(onText);
  currentOnText.current = onText;
  const currentChat = useRef(chat);
  currentChat.current = chat;
  const busy = state !== "idle";

  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);

  useEffect(
    () => () => {
      const session = live.current;
      session.cancelled = true;
      session.recognition?.abort();
      if (session.recorder?.state === "recording") session.recorder.stop();
      session.stream?.getTracks().forEach((track) => track.stop());
      session.controller?.abort();
      session.realtime?.stop();
      onBusyChange(false);
    },
    [onBusyChange],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const engines = voice.data?.engines ?? [];
  const agents = voice.data?.agents ?? [];
  const chosen = resolveVoiceChoice(voice.data, engine, Boolean(chat));
  const isLiveMode = chosen?.kind === "agent";

  const Speech =
    (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition;
  const unavailable =
    disabledReason ||
    (!window.isSecureContext ? "Microphone blocked." : "") ||
    (voice.isPending
      ? "Loading voice engines."
      : voice.isError
        ? "Voice engines could not be loaded. Refresh the chat to try again."
        : !chosen
          ? "No voice engine is available."
          : "") ||
    (chosen?.kind === "agent"
      ? !navigator.mediaDevices?.getUserMedia ||
        (typeof window.RTCPeerConnection !== "function" && typeof window.WebSocket !== "function")
        ? "This browser does not support live voice."
        : ""
      : chosen?.engine.in_browser
        ? !Speech
          ? "This browser does not support speech recognition."
          : ""
        : !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder
          ? "This browser does not support audio recording."
          : "");

  async function start() {
    if (busy || unavailable || !chosen) return;
    setMenuOpen(false);
    const session: typeof live.current = { cancelled: false };
    live.current = session;
    setError("");
    setNotice("");
    setState("opening");

    if (chosen.kind === "agent") {
      const liveChat = currentChat.current;
      if (!liveChat) {
        setState("idle");
        return;
      }
      session.realtime = startRealtimeVoiceCall({
        provider: chosen.agent.id,
        agent: liveChat.agent,
        context: liveChat.context?.(),
        onConnected: () => {
          if (!session.cancelled) setState("live");
        },
        onCommit: (text) => {
          if (!session.cancelled && text.trim()) void commit(text);
        },
        onError: (message) => {
          if (!session.cancelled) {
            setError(message);
            setState("idle");
          }
        },
        onEnded: () => {
          if (!session.cancelled) setState("idle");
        },
      });
      return;
    }

    try {
      if (chosen.engine.in_browser) {
        const recognition = new Speech!();
        session.recognition = recognition;
        recognition.continuous = true;
        recognition.interimResults = false;
        recognition.lang = navigator.language;
        recognition.onresult = (event) => {
          if (session.cancelled) return;
          const words = [];
          for (let index = event.resultIndex; index < event.results.length; index++) {
            if (event.results[index].isFinal) words.push(event.results[index][0].transcript);
          }
          if (!words.length) return;
          currentOnText.current(words.join(" "));
          setFailed(null);
        };
        recognition.onerror = (event) => {
          if (!session.cancelled) {
            setError(
              event.error === "not-allowed"
                ? "Allow microphone access in your browser’s site settings."
                : `Dictation stopped: ${event.error}.`,
            );
            setState("idle");
          }
        };
        recognition.onend = () => {
          if (!session.cancelled) setState("idle");
        };
        recognition.start();
        setState("recording");
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      session.stream = stream;
      if (session.cancelled) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(
        (mime) => MediaRecorder.isTypeSupported(mime),
      );
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      session.recorder = recorder;
      const chunks: Blob[] = [];
      let bytes = 0;
      let limitReached = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size) {
          chunks.push(event.data);
          bytes += event.data.size;
        }
        if (bytes >= clipLimit && recorder.state === "recording") {
          limitReached = true;
          recorder.stop();
        }
      };
      recorder.onerror = () => {
        stream.getTracks().forEach((track) => track.stop());
        session.cancelled = true;
        setError("Audio recording failed. Please try again.");
        setState("idle");
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        if (session.cancelled) return;
        const audio = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
        if (!audio.size) {
          setError("No audio was recorded. Try again.");
          setState("idle");
          return;
        }
        transcribe(session, { audio, engine: chosen.engine.id, limitReached });
      };
      recorder.start(1000);
      setState("recording");
    } catch (cause) {
      session.stream?.getTracks().forEach((track) => track.stop());
      if (!session.cancelled) {
        setError(
          cause instanceof DOMException && cause.name === "NotAllowedError"
            ? "Allow microphone access in your browser’s site settings."
            : "The microphone could not be opened. Please try again.",
        );
        setState("idle");
      }
    }
  }

  /**
   * Sends the reply of a live call. The call is over then, and its agent has been told that the
   * reply was sent, so if the chat refuses it, this is the only copy of what was said.
   */
  async function commit(text: string) {
    // Of the chat that was spoken to: another one can be open by the time a refusal arrives.
    const addText = currentOnText.current;
    try {
      await currentChat.current?.onCommit(text);
    } catch {
      addText(text);
      setError("Your spoken reply was not sent. It is in the composer.");
    }
  }

  function transcribe(session: typeof live.current, clip: Clip) {
    setState("transcribing");
    session.controller = new AbortController();
    void transcribeAudio(clip.audio, clip.engine, session.controller.signal)
      .then((text) => {
        if (session.cancelled) return;
        if (!text.trim()) {
          setError("No speech was recognized. Try again.");
          return;
        }
        currentOnText.current(text);
        setFailed(null);
        if (clip.limitReached)
          setNotice("Recording stopped at the size limit. The text so far was added.");
      })
      .catch((cause) => {
        if (!session.cancelled)
          setFailed({
            ...clip,
            reason: cause instanceof Error ? cause.message : "Transcription failed.",
          });
      })
      .finally(() => {
        if (!session.cancelled) setState("idle");
      });
  }

  /** Sends a recording again: to the engine chosen now if it takes recordings, else to the last. */
  function retry(clip: Clip) {
    // `live` may still hold the session of a call that has ended, which drops every answer.
    const session: typeof live.current = { cancelled: false };
    live.current = session;
    setError("");
    setFailed(null);
    transcribe(session, {
      ...clip,
      engine:
        chosen?.kind === "engine" && !chosen.engine.in_browser ? chosen.engine.id : clip.engine,
    });
  }

  function stop() {
    if (live.current.realtime) {
      live.current.cancelled = true;
      live.current.realtime.stop();
      live.current.realtime = undefined;
      setState("idle");
      return;
    }
    live.current.recognition?.stop();
    if (live.current.recorder?.state === "recording") live.current.recorder.stop();
  }

  const active = state === "recording" || state === "live";
  const showPicker =
    !busy && !unavailable && (engines.length > 1 || (Boolean(chat) && agents.length > 0));
  const micAriaLabel =
    state === "live"
      ? `End ${chosen?.kind === "agent" ? chosen.agent.label : "live voice"} call`
      : state === "recording"
        ? "Stop dictation"
        : chosen?.kind === "agent"
          ? `Talk with ${chosen.agent.label}`
          : "Dictate message";
  const micTitle =
    chosen?.kind === "agent"
      ? `${chosen.agent.label} · ${chosen.agent.detail}`
      : chosen?.kind === "engine"
        ? `${chosen.engine.label} · ${chosen.engine.detail}`
        : undefined;

  return (
    <div
      ref={containerRef}
      data-slot="chat-microphone"
      className="relative flex flex-wrap items-center gap-0.5"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={
          state === "live"
            ? "size-7 text-emerald-600 dark:text-emerald-400"
            : state === "recording"
              ? "size-7 text-red-600 dark:text-red-400"
              : "size-7"
        }
        title={micTitle}
        aria-label={micAriaLabel}
        aria-pressed={active}
        disabled={
          (state === "opening" && !live.current.realtime) ||
          state === "transcribing" ||
          (state === "idle" && !!unavailable)
        }
        disabledReason={
          state === "opening"
            ? isLiveMode
              ? "Connecting live voice session."
              : "Waiting for microphone access."
            : state === "transcribing"
              ? "Transcribing your recording."
              : unavailable || "Voice is unavailable."
        }
        onClick={() => (active || live.current.realtime ? stop() : void start())}
      >
        {state === "opening" || state === "transcribing" ? (
          <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
        ) : state === "recording" ? (
          <Square aria-hidden="true" className="size-3 fill-current" />
        ) : state === "live" ? (
          <Radio aria-hidden="true" className="size-3.5 motion-safe:animate-pulse" />
        ) : isLiveMode ? (
          <Radio aria-hidden="true" className="size-3.5" />
        ) : (
          <Mic aria-hidden="true" className="size-4" />
        )}
      </Button>
      {showPicker && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-slot="chat-microphone-picker"
          className="text-muted-foreground hover:text-foreground size-5"
          aria-label="Choose voice mode"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onClick={() => setMenuOpen((open) => !open)}
        >
          <ChevronDown aria-hidden="true" className="size-3" />
        </Button>
      )}
      {menuOpen && (
        <div
          role="menu"
          data-slot="chat-microphone-menu"
          className="bg-popover text-popover-foreground border-border absolute right-0 bottom-full z-50 mb-1.5 max-h-80 w-64 overflow-y-auto rounded-lg border p-1 shadow-md"
        >
          {chat && agents.length > 0 && (
            <div className="mb-1">
              <div className="text-muted-foreground px-2 py-1 text-[10px] font-medium tracking-wide uppercase">
                Live voice
              </div>
              {agents.map((item) => {
                const storageId = voiceAgentStorageId(item.id);
                const selected = chosen?.storageId === storageId;
                return (
                  <button
                    key={storageId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    disabled={!item.ready}
                    className="hover:bg-accent hover:text-accent-foreground flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                    onClick={() => {
                      setEngine(storageId);
                      setError("");
                      setMenuOpen(false);
                    }}
                  >
                    <span className="flex items-center gap-1.5 text-xs">
                      <span className={selected ? "font-medium" : ""}>{item.label}</span>
                      {selected && <Check aria-hidden="true" className="size-3" />}
                    </span>
                    <span className="text-muted-foreground text-[11px] leading-tight">
                      {item.detail}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {chat && agents.length > 0 && engines.length > 0 && (
            <div className="bg-border my-1 h-px" />
          )}
          {engines.length > 0 && (
            <div>
              <div className="text-muted-foreground px-2 py-1 text-[10px] font-medium tracking-wide uppercase">
                Dictation
              </div>
              {engines.map((item) => {
                const selected = chosen?.storageId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    disabled={!item.ready}
                    className="hover:bg-accent hover:text-accent-foreground flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                    onClick={() => {
                      setEngine(item.id);
                      setError("");
                      setMenuOpen(false);
                    }}
                  >
                    <span className="flex items-center gap-1.5 text-xs">
                      <span className={selected ? "font-medium" : ""}>{item.label}</span>
                      {selected && <Check aria-hidden="true" className="size-3" />}
                    </span>
                    <span className="text-muted-foreground text-[11px] leading-tight">
                      {item.detail}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {busy && (
        <span role="status" className="text-muted-foreground pl-0.5 text-[11px]">
          {state === "live"
            ? `${chosen?.kind === "agent" ? chosen.agent.label : "Live"}…`
            : state === "recording"
              ? "Listening…"
              : state === "transcribing"
                ? "Transcribing…"
                : isLiveMode
                  ? `Connecting ${chosen?.kind === "agent" ? chosen.agent.label : "live"}…`
                  : "Opening microphone…"}
        </span>
      )}
      {notice && (
        <span role="status" className="text-muted-foreground basis-full text-xs">
          {notice}
        </span>
      )}
      {error && (
        <span role="alert" className="text-destructive basis-full text-xs">
          {error}
        </span>
      )}
      {failed && !busy && (
        <div className="flex basis-full flex-wrap items-center gap-2">
          <span role="alert" className="text-destructive text-xs">
            {failed.reason}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-xs"
            disabled={!!disabledReason}
            disabledReason={disabledReason}
            onClick={() => retry(failed)}
          >
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}
