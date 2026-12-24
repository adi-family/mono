/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { CallClient, type CallSnapshot } from "./call-client";

/** A device that the browser has opened for the page. It is in use until the page stops it. */
class FakeTrack extends EventTarget {
  readonly kind = "audio";
  enabled = true;
  readyState = "live";
  constructor(readonly deviceId: string) {
    super();
  }
  getSettings() {
    return { deviceId: this.deviceId };
  }
  stop() {
    this.readyState = "ended";
  }
  /** Goes away by itself, which is the only end that a page hears of. */
  unplug() {
    this.stop();
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks;
  }
}

/** A node of the audio graph, with every parameter that some kind of node has. */
class FakeAudioNode {
  readonly outputs = new Set<FakeAudioNode>();
  readonly gain = { value: 1 };
  readonly frequency = { value: 0 };
  readonly Q = { value: 0 };
  readonly threshold = { value: 0 };
  readonly knee = { value: 0 };
  readonly ratio = { value: 0 };
  readonly attack = { value: 0 };
  readonly release = { value: 0 };
  readonly port: { onmessage?: (event: { data: Float32Array }) => void } = {};
  connect(node: FakeAudioNode) {
    this.outputs.add(node);
  }
  disconnect() {
    this.outputs.clear();
  }
  /** Whether sound that leaves this node arrives at `node`. */
  reaches(node: FakeAudioNode): boolean {
    return [...this.outputs].some(
      (next) => next === node || (next.gain.value > 0 && next.reaches(node)),
    );
  }
}

/** A request for a microphone, which the test answers by hand. */
interface DeviceRequest {
  /** The device asked for, or undefined for the system default. */
  deviceId: string | undefined;
  grant: () => Promise<void>;
  refuse: () => Promise<void>;
}

/** Lets everything run that an answer has set in motion. The client itself waits only for answers. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Opens a page, with a client that is in no call yet, in a browser that has as much of the media APIs
 * as the client uses. No clock runs: the worker behind the client's timers never ticks.
 */
function openPage(context: TestContext) {
  const requests: DeviceRequest[] = [];
  const tracks: FakeTrack[] = [];
  const sockets: FakeSocket[] = [];
  const sources: { stream: FakeStream; node: FakeAudioNode }[] = [];
  let captureNode = new FakeAudioNode();
  let graphBuilt = Promise.resolve();

  class FakeSocket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    readonly sent: (string | Uint8Array)[] = [];
    constructor(readonly url: string) {
      super();
      sockets.push(this);
    }
    send(data: string | Uint8Array) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
    /** The server lets the caller into the room. */
    admit() {
      this.readyState = FakeSocket.OPEN;
      this.dispatchEvent(new Event("open"));
      const welcome = { type: "welcome", self: { slot: 1, name: "You" }, participants: [] };
      this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(welcome) }));
    }
  }
  class FakeAudioContext {
    readonly state = "running";
    readonly sampleRate = 48_000;
    readonly currentTime = 0;
    readonly destination = new FakeAudioNode();
    readonly audioWorklet = { addModule: () => graphBuilt };
    readonly createDynamicsCompressor = () => new FakeAudioNode();
    readonly createGain = () => new FakeAudioNode();
    readonly createBiquadFilter = () => new FakeAudioNode();
    createMediaStreamSource(stream: FakeStream) {
      const node = new FakeAudioNode();
      sources.push({ stream, node });
      return node;
    }
    async close() {}
  }
  const mediaDevices = Object.assign(new EventTarget(), {
    getUserMedia: ({ audio }: { audio: { deviceId?: { exact: string } } }) =>
      new Promise<FakeStream>((resolve, reject) => {
        const deviceId = audio.deviceId?.exact;
        requests.push({
          deviceId,
          grant: () => {
            const track = new FakeTrack(deviceId ?? "built-in");
            tracks.push(track);
            resolve(new FakeStream([track]));
            return settled();
          },
          refuse: () => {
            reject(new DOMException("Device in use", "NotReadableError"));
            return settled();
          },
        });
      }),
  });
  const globals: Record<string, unknown> = {
    window: Object.assign(new EventTarget(), {
      location: { protocol: "https:", host: "app.adi" },
      AudioContext: FakeAudioContext,
    }),
    document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
    navigator: { mediaDevices },
    WebSocket: FakeSocket,
    Worker: class {
      postMessage() {}
      terminate() {}
    },
    AudioWorkletNode: class extends FakeAudioNode {
      constructor() {
        super();
        captureNode = this;
      }
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  let snapshot = {} as CallSnapshot;
  const client = new CallClient(
    (next) => (snapshot = next),
    () => {},
  );
  context.after(() => {
    client.disconnect();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  return {
    client,
    requests,
    sockets,
    get snapshot() {
      return snapshot;
    },
    /** The microphones that are switched on, whether the call uses them or not. */
    open: () => tracks.filter((track) => track.readyState === "live").map((t) => t.deviceId),
    /** The microphones that the room can hear. */
    heard: () =>
      sources
        .filter(({ node }) => node.reaches(captureNode))
        .flatMap(({ stream }) => stream.tracks)
        .filter((track) => track.readyState === "live" && track.enabled)
        .map((track) => track.deviceId),
    /** What the room was told last about the caller. */
    told: () => {
      const states = sockets.at(-1)!.sent.filter((sent) => String(sent).includes('"state"'));
      return JSON.parse(String(states.at(-1))) as { muted: boolean; speaking: boolean };
    },
    speak: () => captureNode.port.onmessage?.({ data: new Float32Array(128).fill(0.5) }),
    unplug: (deviceId: string) =>
      tracks.find((t) => t.deviceId === deviceId && t.readyState === "live")!.unplug(),
    /** Holds up the audio graph that microphones are connected to, until the returned call. */
    holdGraph() {
      let built = () => {};
      graphBuilt = new Promise<void>((resolve) => (built = resolve));
      return () => {
        built();
        return settled();
      };
    },
  };
}

/** Joins a call with the default microphone, "built-in". */
async function joinCall(context: TestContext) {
  const page = openPage(context);
  const joined = page.client.connect("custom:room");
  await settled();
  await page.requests[0]!.grant();
  await joined;
  page.sockets[0]!.admit();
  return page;
}

test("a microphone that cannot be opened leaves none open, and Unmute asks for one again", async (context) => {
  const call = await joinCall(context);
  assert.deepEqual(call.heard(), ["built-in"]);
  call.speak();
  assert.equal(call.snapshot.speaking, true);

  void call.client.setAudioInputDevice("headset");
  assert.equal(call.requests.at(-1)!.deviceId, "headset");
  await call.requests.at(-1)!.refuse();
  assert.deepEqual(call.open(), []);
  assert.equal(call.snapshot.muted, true);
  assert.equal(call.snapshot.speaking, false);
  assert.equal(call.snapshot.audioInputDeviceId, "");
  assert.match(call.snapshot.micNotice ?? "", /Could not open the microphone.*Unmute/);
  assert.deepEqual([call.told().muted, call.told().speaking], [true, false]);

  call.client.setMuted(false);
  assert.equal(call.requests.length, 3);
  assert.equal(call.requests[2]!.deviceId, undefined);
  await call.requests[2]!.grant();
  assert.deepEqual(call.heard(), ["built-in"]);
  assert.equal(call.snapshot.muted, false);
  assert.equal(call.snapshot.micNotice, null);
});

test("a microphone that went away and cannot be replaced is asked for again by Unmute", async (context) => {
  const call = await joinCall(context);
  call.unplug("built-in");
  await call.requests.at(-1)!.refuse();
  assert.equal(call.snapshot.muted, true);

  call.client.setMuted(false);
  assert.equal(call.requests.length, 3);
  await call.requests[2]!.grant();
  assert.deepEqual(call.heard(), ["built-in"]);
});

for (const answer of ["grant", "refuse"] as const) {
  test(`the microphone chosen last stays when an earlier choice is answered late (${answer})`, async (context) => {
    const call = await joinCall(context);
    void call.client.setAudioInputDevice("headset");
    void call.client.setAudioInputDevice("webcam");
    const [headset, webcam] = call.requests.slice(-2);

    await webcam!.grant();
    await headset![answer]();
    assert.deepEqual(call.open(), ["webcam"]);
    assert.deepEqual(call.heard(), ["webcam"]);
    assert.equal(call.snapshot.muted, false);
    assert.equal(call.snapshot.audioInputDeviceId, "webcam");
  });

  test(`an earlier choice that is answered first changes nothing (${answer})`, async (context) => {
    const call = await joinCall(context);
    void call.client.setAudioInputDevice("headset");
    void call.client.setAudioInputDevice("webcam");
    const [headset, webcam] = call.requests.slice(-2);

    await headset![answer]();
    assert.deepEqual(call.open(), ["built-in"]);
    assert.equal(call.snapshot.muted, false);
    await webcam!.refuse();
    assert.deepEqual(call.open(), []);
    assert.equal(call.snapshot.muted, true);
  });
}

test("a device chosen by hand counts, not the replacement of an unplugged microphone", async (context) => {
  const call = await joinCall(context);
  // The replacement is asked for first and stays unanswered for now.
  call.unplug("built-in");
  assert.equal(call.requests.length, 2);
  void call.client.setAudioInputDevice("headset");
  await call.requests[2]!.refuse();
  assert.equal(call.snapshot.muted, true);
  call.client.setMuted(false);
  assert.equal(call.requests.length, 4);
  await call.requests[3]!.grant();
  assert.deepEqual(call.heard(), ["built-in"]);

  // The microphone goes away while the chosen one is being opened.
  void call.client.setAudioInputDevice("webcam");
  call.unplug("built-in");
  assert.equal(call.requests.length, 5);
  await call.requests[4]!.grant();
  assert.deepEqual(call.heard(), ["webcam"]);

  // The first replacement is answered after all.
  await call.requests[1]!.grant();
  assert.deepEqual(call.open(), ["webcam"]);
});

test("Unmute asks for a microphone again while the first request is unanswered", async (context) => {
  const page = openPage(context);
  void page.client.connect("custom:room");
  await settled();
  // Firefox leaves a question that somebody clicks away unanswered.
  page.client.setMuted(true);
  page.client.setMuted(false);
  assert.equal(page.requests.length, 2);
  await page.requests[1]!.grant();
  assert.deepEqual(page.heard(), ["built-in"]);
});

test("a microphone let go of while the audio graph is built is not connected to it", async (context) => {
  const page = openPage(context);
  const finishGraph = page.holdGraph();
  void page.client.connect("custom:room");
  await settled();
  await page.requests[0]!.grant();
  void page.client.setAudioInputDevice("headset");
  await page.requests[1]!.refuse();
  const { micNotice } = page.snapshot;
  assert.ok(micNotice);

  await finishGraph();
  assert.deepEqual(page.open(), []);
  assert.equal(page.snapshot.micNotice, micNotice);
  assert.equal(page.snapshot.audioInputDeviceId, "");
});
