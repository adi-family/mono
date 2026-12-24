/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { VoiceState } from "../lib/app-chat";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { ChatMicrophone } from "./ChatMicrophone";

/** The largest clip the server takes: `MAX_CLIP` in crates/adi-webapp-api/src/handlers/voice.rs. */
const serverLimit = 8 << 20;
const rateLimited = "OpenAI returned 429 Too Many Requests: Rate limit reached";

const voice: VoiceState = {
  engines: [
    { id: "browser", label: "Browser", ready: true, in_browser: true, detail: "Built in" },
    { id: "openai", label: "OpenAI", ready: true, in_browser: false, detail: "gpt-4o-transcribe" },
    { id: "groq", label: "Groq", ready: true, in_browser: false, detail: "whisper-large-v3" },
  ],
  default_engine: "openai",
  agents: [
    { id: "openai", label: "Live agent", ready: true, model: "gpt-realtime", detail: "Talks" },
  ],
  default_agent: "openai",
};

/** As much of a DOM node as React draws the microphone with and a test reads and clicks. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes = new Map<string, string>();
  parentNode?: FakeNode;
  children: FakeNode[] = [];
  listeners: { type: string; listener: (event: object) => void }[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.push({ type, listener });
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = undefined;
  }
  get textContent(): string {
    return this.nodeValue + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.children = [];
    this.nodeValue = text;
  }
  all(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.all(matches),
    ]);
  }
  async click() {
    await act(async () => {
      for (let node: FakeNode | undefined = this; node; node = node.parentNode)
        for (const on of node.listeners)
          if (on.type === "click")
            on.listener({ type: "click", target: this, button: 0, preventDefault() {} });
    });
  }
}

/** The browser's own recognition, in which the test says what is heard. */
class FakeRecognition {
  static running?: FakeRecognition;
  onresult?: (event: object) => void;
  onerror?: (event: { error: string }) => void;
  onend?: () => void;
  start() {
    FakeRecognition.running = this;
  }
  stop() {
    this.onend?.();
  }
  abort() {}
}

/** One recording on its way to the server, which answers when the test says so. */
interface Upload {
  engine: string | null;
  audio: Blob;
  signal: AbortSignal;
  answer: (answer: { text: string } | { error: string } | Error) => Promise<void>;
}

/** Opens a chat's microphone, set to dictate through OpenAI, in a browser that can record. */
async function openMicrophone(context: TestContext) {
  const document = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const recorders: Recorder[] = [];
  class Recorder {
    static isTypeSupported = () => true;
    state = "inactive";
    /** What it hears between the last chunk it handed over and the end. */
    rest: BlobPart = "";
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    readonly mimeType: string;
    constructor(_stream: unknown, options: { mimeType: string }) {
      this.mimeType = options.mimeType;
      recorders.push(this);
    }
    start() {
      this.state = "recording";
    }
    // As in a browser, the rest of the sound arrives after `stop` has returned.
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob([this.rest]) });
        this.onstop?.();
      });
    }
  }

  const uploads: Upload[] = [];
  const stored = new Map([["adi.voice.engine.v1", "openai"]]);
  const microphone = {
    uploads,
    /** The texts it added to the message, in order. */
    added: [] as string[],
    /** Whether the composer has to wait for it. */
    busy: false,
    /** While true, no program gets the device. */
    unplugged: false,
    /** The devices it has opened and not let go of. */
    open: new Set<object>(),
    shown: (role: "alert" | "status") =>
      page.all((node) => node.attributes.get("role") === role).map((node) => node.textContent),
    button: (label: string) =>
      page.all(
        (node) =>
          node.tagName === "button" &&
          (node.attributes.get("aria-label") ?? node.textContent).startsWith(label),
      )[0] as FakeNode | undefined,
    async click(label: string) {
      const button = microphone.button(label);
      assert.ok(button, `there is a button ${label}`);
      await button.click();
    },
    async choose(engine: string) {
      await microphone.click("Choose voice mode");
      await microphone.click(engine);
    },
    async record() {
      await microphone.click("Dictate message");
      return recorders[recorders.length - 1];
    },
    /** Dictates `sound` from the first click to the last, up to the request that sends it. */
    async dictate(sound: string) {
      (await microphone.record()).rest = sound;
      await microphone.click("Stop dictation");
      return uploads[uploads.length - 1];
    },
    show: (disabledReason = "") =>
      act(async () =>
        root.render(
          <QueryClientProvider client={cache}>
            <ChatMicrophone
              onText={addText}
              onBusyChange={setBusy}
              disabledReason={disabledReason}
              chat={{ onCommit() {} }}
            />
          </QueryClientProvider>,
        ),
      ),
    leave: () => act(async () => root.unmount()),
  };
  const addText = (text: string) => void microphone.added.push(text);
  const setBusy = (busy: boolean) => void (microphone.busy = busy);

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      isSecureContext: true,
      MediaRecorder: Recorder,
      SpeechRecognition: FakeRecognition,
      WebSocket: class {},
      HTMLIFrameElement: class {},
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
      },
      addEventListener() {},
      removeEventListener() {},
      clearTimeout() {},
    },
    MediaRecorder: Recorder,
    navigator: {
      mediaDevices: {
        async getUserMedia() {
          if (microphone.unplugged) throw new DOMException("No microphone", "NotFoundError");
          const track = { stop: () => void microphone.open.delete(track) };
          microphone.open.add(track);
          return { getTracks: () => [track] };
        },
      },
    },
    fetch: (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url, "http://app.adi");
      return new Promise((resolve, reject) => {
        // The live agent is never put through.
        if (!pathname.endsWith("/voice/transcribe")) return;
        uploads.push({
          engine: searchParams.get("engine"),
          audio: init.body as Blob,
          signal: init.signal!,
          answer: (answer) =>
            act(async () => {
              if (answer instanceof Error) reject(answer);
              else resolve({ ok: !("error" in answer), json: async () => answer });
            }),
        });
      });
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const cache = new QueryClient();
  cache.setQueryData(chatQueryKeys.voice, voice);
  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await microphone.leave();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await microphone.show();
  return microphone;
}

for (const attempts of [1, 2])
  test(`a recording that reaches the size limit is transcribed up to there at attempt ${attempts}`, async (context) => {
    const microphone = await openMicrophone(context);
    const recorder = await microphone.record();
    const second = new Uint8Array(256 << 10);
    recorder.rest = second;
    let recorded = second.length;
    while (recorder.state === "recording" && recorded < 2 * serverLimit) {
      recorded += second.length;
      await act(async () => recorder.ondataavailable?.({ data: new Blob([second]) }));
    }

    assert.deepEqual(microphone.shown("alert"), []);
    assert.deepEqual(microphone.shown("status"), ["Transcribing…"]);
    assert.equal(microphone.open.size, 0, "the microphone is released");
    const { audio } = microphone.uploads[0];
    assert.equal(audio.size, recorded, "everything that was recorded is sent");
    assert.ok(audio.size <= serverLimit, "the server takes it");
    assert.ok(audio.size > 0.9 * serverLimit, "it did not stop long before it had to");

    if (attempts === 2) {
      await microphone.uploads[0].answer({ error: rateLimited });
      await microphone.click("Try again");
    }
    assert.equal(microphone.uploads.length, attempts);
    await microphone.uploads[attempts - 1].answer({ text: "A long note" });
    assert.deepEqual(microphone.added, ["A long note"]);
    assert.deepEqual(microphone.shown("alert"), []);
    assert.deepEqual(microphone.shown("status"), [
      "Recording stopped at the size limit. The text so far was added.",
    ]);

    await microphone.record();
    assert.deepEqual(microphone.shown("status"), ["Listening…"], "the next one starts afresh");
  });

for (const { name, failure, reason } of [
  { name: "the provider refuses", failure: { error: rateLimited }, reason: rateLimited },
  { name: "is lost on the way", failure: new TypeError("Load failed"), reason: "Load failed" },
])
  test(`a recording that ${name} can be sent again until its text is there`, async (context) => {
    const microphone = await openMicrophone(context);
    const first = await microphone.dictate("two minutes of speech");
    await first.answer(failure);
    assert.deepEqual(microphone.shown("alert"), [reason]);
    assert.deepEqual(microphone.added, []);
    assert.equal(microphone.busy, false);

    await microphone.click("Try again");
    assert.deepEqual(microphone.shown("status"), ["Transcribing…"]);
    assert.deepEqual(microphone.shown("alert"), []);
    assert.equal(microphone.button("Try again"), undefined, "it is not sent twice at once");
    assert.equal(microphone.busy, true, "the message waits for the text");
    await microphone.uploads[1].answer(failure);
    assert.deepEqual(microphone.shown("alert"), [reason]);

    await microphone.click("Try again");
    await microphone.uploads[2].answer({ text: "Two minutes of speech" });
    assert.deepEqual(microphone.added, ["Two minutes of speech"]);
    assert.deepEqual(microphone.shown("alert"), []);
    assert.deepEqual(microphone.shown("status"), []);
    assert.equal(microphone.button("Try again"), undefined);
    assert.equal(microphone.busy, false);
    assert.deepEqual(
      microphone.uploads.map(({ engine, audio }) => [engine, audio === first.audio]),
      Array(3).fill(["openai", true]),
      "every request sent the same recording",
    );
  });

test("a recording is sent again to the engine chosen by then if that takes recordings", async (context) => {
  const microphone = await openMicrophone(context);
  await (await microphone.dictate("a note")).answer({ error: rateLimited });

  await microphone.choose("Groq");
  assert.deepEqual(microphone.shown("alert"), [rateLimited], "it waits for the choice");
  await microphone.click("Try again");
  await microphone.uploads[1].answer({ error: "Groq returned 503" });

  await microphone.choose("Live agent");
  await microphone.click("Talk with Live agent");
  assert.equal(microphone.button("Try again"), undefined, "one thing at a time");
  await microphone.click("Talk with Live agent"); // Hangs up.
  await microphone.click("Try again");
  await microphone.uploads[2].answer({ error: "Groq returned 503" });

  await microphone.choose("Browser");
  await microphone.click("Try again");
  await microphone.uploads[3].answer({ text: "A note" });
  assert.deepEqual(
    microphone.uploads.map(({ engine }) => engine),
    ["openai", "groq", "groq", "groq"],
  );
  assert.deepEqual(microphone.added, ["A note"]);
});

test("a recording waits while later dictations bring no text", async (context) => {
  const microphone = await openMicrophone(context);
  await (await microphone.dictate("a note")).answer({ error: rateLimited });

  microphone.unplugged = true;
  await microphone.click("Dictate message");
  assert.deepEqual(microphone.shown("alert"), [
    "The microphone could not be opened. Please try again.",
    rateLimited,
  ]);

  microphone.unplugged = false;
  await (await microphone.dictate("a cough")).answer({ text: " " });
  assert.deepEqual(microphone.shown("alert"), [
    "No speech was recognized. Try again.",
    rateLimited,
  ]);

  await microphone.choose("Browser");
  await microphone.click("Dictate message");
  await act(async () => FakeRecognition.running?.onerror?.({ error: "network" }));
  assert.deepEqual(microphone.shown("alert"), ["Dictation stopped: network.", rateLimited]);

  await microphone.click("Try again");
  await microphone.uploads[2].answer({ text: "A note" });
  assert.deepEqual(microphone.added, ["A note"]);
  assert.deepEqual(microphone.shown("alert"), []);
});

for (const engine of ["OpenAI", "Browser"])
  test(`a recording makes way for text dictated through ${engine}`, async (context) => {
    const microphone = await openMicrophone(context);
    await (await microphone.dictate("a note")).answer({ error: rateLimited });
    await microphone.choose(engine);
    if (engine === "Browser") {
      await microphone.click("Dictate message");
      const results = [{ isFinal: true, 0: { transcript: "The note once more" } }];
      await act(async () => FakeRecognition.running?.onresult?.({ resultIndex: 0, results }));
      await microphone.click("Stop dictation");
    } else {
      await (await microphone.dictate("once more")).answer({ text: "The note once more" });
    }
    assert.deepEqual(microphone.added, ["The note once more"]);
    assert.deepEqual(microphone.shown("alert"), []);
    assert.equal(microphone.button("Try again"), undefined);
  });

test("a recording in which no speech is found is not offered again", async (context) => {
  const microphone = await openMicrophone(context);
  await (await microphone.dictate("a cough")).answer({ error: rateLimited });
  await microphone.click("Try again");
  await microphone.uploads[1].answer({ text: "" });
  assert.deepEqual(microphone.shown("alert"), ["No speech was recognized. Try again."]);
  assert.equal(microphone.button("Try again"), undefined);
  assert.deepEqual(microphone.added, []);
});

test("a recording cannot be sent again while the composer is disabled", async (context) => {
  const microphone = await openMicrophone(context);
  await (await microphone.dictate("a note")).answer({ error: rateLimited });
  await microphone.show("Sending message.");
  await microphone.click("Try again");
  assert.equal(microphone.uploads.length, 1);
  await microphone.show();
  await microphone.click("Try again");
  assert.equal(microphone.uploads.length, 2);
});

test("leaving the chat while recording releases the microphone and sends nothing", async (context) => {
  const microphone = await openMicrophone(context);
  await microphone.record();
  assert.equal(microphone.open.size, 1);
  await microphone.leave();
  assert.equal(microphone.open.size, 0);
  assert.equal(microphone.uploads.length, 0);
});

test("leaving the chat drops a recording that is being sent again", async (context) => {
  const microphone = await openMicrophone(context);
  await (await microphone.dictate("a note")).answer({ error: rateLimited });
  await microphone.click("Try again");
  await microphone.leave();
  assert.equal(microphone.uploads[1].signal.aborted, true);
  assert.equal(microphone.busy, false);
  await microphone.uploads[1].answer({ text: "A note" });
  assert.deepEqual(microphone.added, []);
});
