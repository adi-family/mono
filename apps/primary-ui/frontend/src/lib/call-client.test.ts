/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { CallClient, type CallSnapshot } from "./call-client";

/** A device that the browser has opened for the page. It is in use until the page stops it. */
class FakeTrack extends EventTarget {
  enabled = true;
  readyState = "live";
  constructor(
    readonly kind: "audio" | "video",
    readonly deviceId: string,
  ) {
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
    return this.tracks.filter((track) => track.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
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

/** A request for a microphone, a camera or a screen to share, which the test answers by hand. */
interface DeviceRequest {
  /** The device asked for, or undefined for the system default. */
  deviceId: string | undefined;
  /** Whether no other device will do. */
  exact: boolean;
  /** `source` is what somebody picks to share, or what the browser takes for the default camera. */
  grant: (source?: string) => Promise<void>;
  /**
   * `reason` is the name of the browser's error, and `message` its text. By default, another program
   * uses the device.
   */
  refuse: (reason?: string, message?: string) => Promise<void>;
}

/** Lets everything run that an answer has set in motion. The client itself waits only for answers. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Opens a page, with a client that is in no call yet, in a browser that has as much of the media APIs
 * as the client uses. No clock runs: the worker behind the client's timers never ticks, and a delay
 * ends when the test says so.
 */
function openPage(context: TestContext) {
  const requests: DeviceRequest[] = [];
  const tracks: FakeTrack[] = [];
  const wakeLocks: { held: boolean; grant: () => Promise<void> }[] = [];
  const sockets: FakeSocket[] = [];
  /** The timers that run in the worker. */
  const ticking = new Set<number>();
  const delayed = new Map<number, () => void>();
  const sources: { stream: FakeStream; node: FakeAudioNode }[] = [];
  let captureNode = new FakeAudioNode();
  let graphBuilt = Promise.resolve();
  let pictureStarted = Promise.resolve();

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
      this.receive({ type: "welcome", self: { slot: 1, name: "You" }, participants: [] });
    }
    receive(message: object) {
      this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) }));
    }
    drop(code: number) {
      this.close();
      this.dispatchEvent(Object.assign(new Event("close"), { code, reason: "" }));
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
  type Constraints = { deviceId?: { exact?: string; ideal?: string } };
  const ask = (wanted: Constraints["deviceId"], granted: (source?: string) => FakeTrack[]) =>
    new Promise<FakeStream>((resolve, reject) => {
      requests.push({
        deviceId: wanted?.exact ?? wanted?.ideal,
        exact: wanted?.exact !== undefined,
        grant: (source) => {
          const stream = new FakeStream(granted(source));
          tracks.push(...stream.tracks);
          resolve(stream);
          return settled();
        },
        refuse: (reason = "NotReadableError", message = "Refused") => {
          reject(new DOMException(message, reason));
          return settled();
        },
      });
    });
  const mediaDevices = Object.assign(new EventTarget(), {
    getUserMedia({ audio, video }: { audio?: Constraints; video?: Constraints }) {
      const wanted = (audio ?? video)?.deviceId;
      const deviceId = wanted?.exact ?? wanted?.ideal;
      return ask(wanted, (source = "camera") => [
        audio
          ? new FakeTrack("audio", deviceId ?? "built-in")
          : new FakeTrack("video", deviceId ?? source),
      ]);
    },
    getDisplayMedia: () =>
      ask(undefined, (surface = "tab") => [
        new FakeTrack("video", surface),
        new FakeTrack("audio", `${surface}'s sound`),
      ]),
  });
  const wakeLock = {
    request: () =>
      new Promise<object>((resolve) => {
        const lock = {
          held: false,
          grant: () => {
            lock.held = true;
            resolve({
              get released() {
                return !lock.held;
              },
              release: async () => void (lock.held = false),
            });
            return settled();
          },
        };
        wakeLocks.push(lock);
      }),
  };
  let lastDelay = 0;
  const window = Object.assign(new EventTarget(), {
    location: { protocol: "https:", host: "app.adi" },
    AudioContext: FakeAudioContext,
    setTimeout(callback: () => void) {
      lastDelay += 1;
      delayed.set(lastDelay, callback);
      return lastDelay;
    },
    clearTimeout: (id: number) => void delayed.delete(id),
  });
  const document = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    createElement: () => ({
      play() {
        const started = pictureStarted;
        pictureStarted = Promise.resolve();
        return started;
      },
    }),
  });
  const globals: Record<string, unknown> = {
    window,
    document,
    navigator: { mediaDevices, wakeLock },
    MediaStream: FakeStream,
    WebSocket: FakeSocket,
    Worker: class {
      postMessage({ cmd, id }: { cmd: "start" | "stop"; id: number }) {
        if (cmd === "start") ticking.add(id);
        else ticking.delete(id);
      }
      terminate() {
        ticking.clear();
      }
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
    wakeLocks,
    sockets,
    ticking,
    window,
    document,
    mediaDevices,
    get snapshot() {
      return snapshot;
    },
    /** All that is switched on, whether the call uses it or not. */
    open: () => [
      ...tracks.filter((track) => track.readyState === "live").map((track) => track.deviceId),
      ...wakeLocks.filter((lock) => lock.held).map(() => "wake lock"),
    ],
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
      return JSON.parse(String(states.at(-1))) as Record<
        "muted" | "speaking" | "video" | "screen",
        boolean
      >;
    },
    speak: () => captureNode.port.onmessage?.({ data: new Float32Array(128).fill(0.5) }),
    /** Takes a device away, which the page hears from the track or only from a change of devices. */
    unplug(deviceId: string, reportedBy: "track" | "devices" = "track") {
      const track = tracks.find((t) => t.deviceId === deviceId && t.readyState === "live")!;
      if (reportedBy === "track") return track.unplug();
      track.stop();
      mediaDevices.dispatchEvent(new Event("devicechange"));
    },
    /** Ends the delay before the next attempt to reconnect. */
    endDelay() {
      const callbacks = [...delayed.values()];
      delayed.clear();
      for (const callback of callbacks) callback();
    },
    /** Holds up the audio graph that microphones are connected to, until the returned call. */
    holdGraph() {
      let built = () => {};
      graphBuilt = new Promise<void>((resolve) => (built = resolve));
      return () => {
        built();
        return settled();
      };
    },
    /** Holds up the first picture of the next camera or share, until the returned call. */
    holdPicture() {
      let started = () => {};
      pictureStarted = new Promise<void>((resolve) => (started = resolve));
      return () => {
        started();
        return settled();
      };
    },
  };
}

/** Joins a call with the default microphone, "built-in". */
async function joinCall(context: TestContext, options?: { withVideo: boolean }) {
  const page = openPage(context);
  const joined = page.client.connect("custom:room", options);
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
  // The page no longer shows muted, but nobody hears the caller before the answer.
  assert.match(call.snapshot.micNotice ?? "", /^Waiting for the microphone — nobody can hear you/);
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

for (const reportedBy of ["track", "devices"] as const) {
  test(`losing the microphone shows while the chosen one is unanswered (reported by the ${reportedBy})`, async (context) => {
    const call = await joinCall(context);
    call.speak();
    assert.equal(call.told().speaking, true);
    void call.client.setAudioInputDevice("headset");
    call.unplug("built-in", reportedBy);
    assert.match(call.snapshot.micNotice ?? "", /was disconnected — nobody can hear you/);
    assert.equal(call.snapshot.speaking, false);
    assert.equal(call.told().speaking, false);
    // The default microphone does not compete with the choice.
    assert.equal(call.requests.length, 2);

    // The browser never answers that request, so the caller does what the notice says.
    call.client.setMuted(true);
    call.client.setMuted(false);
    assert.equal(call.requests.length, 3);
    assert.equal(call.requests[2]!.deviceId, "headset");
    await call.requests[2]!.grant();
    assert.deepEqual(call.heard(), ["headset"]);
    assert.equal(call.snapshot.micNotice, null);
  });
}

test("Unmute asks again for the replacement of an unplugged microphone", async (context) => {
  const call = await joinCall(context);
  void call.client.setAudioInputDevice("headset");
  await call.requests[1]!.grant();
  call.speak();
  assert.equal(call.told().speaking, true);
  call.unplug("headset");
  assert.match(call.snapshot.micNotice ?? "", /^Audio device changed/);
  assert.equal(call.snapshot.speaking, false);
  assert.equal(call.told().speaking, false);
  // The same loss, reported for the second time.
  call.mediaDevices.dispatchEvent(new Event("devicechange"));
  assert.match(call.snapshot.micNotice ?? "", /^Audio device changed/);
  assert.equal(call.requests.length, 3);

  call.client.setMuted(true);
  call.client.setMuted(false);
  assert.equal(call.requests.length, 4);
  // Not the device that is gone.
  assert.equal(call.requests[3]!.deviceId, undefined);
  await call.requests[3]!.grant();
  assert.deepEqual(call.heard(), ["built-in"]);
});

test("a device chosen by a muted caller replaces the one that was asked for before", async (context) => {
  const page = openPage(context);
  void page.client.connect("custom:room");
  await settled();
  page.client.setMuted(true);
  void page.client.setAudioInputDevice("webcam");
  assert.equal(page.requests.length, 2);
  const [first, webcam] = page.requests;
  await webcam!.grant();
  await first!.grant();
  assert.deepEqual(page.open(), ["webcam"]);
  assert.equal(page.snapshot.audioInputDeviceId, "webcam");
});

test("a call that is joined before the chosen microphone is open says so", async (context) => {
  const page = openPage(context);
  const joined = page.client.connect("custom:room");
  await settled();
  void page.client.setAudioInputDevice("webcam");
  // Joining waits only for the first request, although its answer no longer counts.
  await page.requests[0]!.grant();
  await joined;
  page.sockets[0]!.admit();
  assert.deepEqual(page.open(), []);
  assert.match(page.snapshot.micNotice ?? "", /^Waiting for the microphone — nobody can hear you/);

  await page.requests[1]!.grant();
  assert.deepEqual(page.heard(), ["webcam"]);
  assert.equal(page.snapshot.micNotice, null);
});

test("a call says nothing of an unanswered microphone that its caller does not miss", async (context) => {
  const page = openPage(context);
  const joined = page.client.connect("custom:room");
  await settled();
  page.client.setMuted(true);
  void page.client.setAudioInputDevice("webcam");
  await page.requests[0]!.grant();
  await joined;
  page.sockets[0]!.admit();
  assert.equal(page.snapshot.status, "connected");
  assert.equal(page.snapshot.micNotice, null);

  // Not muted any more, but heard through the microphone in use until the next one is open.
  await page.requests[1]!.grant();
  page.client.setMuted(false);
  void page.client.setAudioInputDevice("headset");
  page.sockets[0]!.drop(1006);
  page.endDelay();
  page.sockets[1]!.admit();
  assert.equal(page.snapshot.status, "connected");
  assert.deepEqual(page.heard(), ["webcam"]);
  assert.equal(page.snapshot.micNotice, null);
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

/** Joins a call and switches on all there is. */
async function joinWithEverything(context: TestContext) {
  const call = await joinCall(context, { withVideo: true });
  await call.wakeLocks[0]!.grant();
  await call.requests[1]!.grant();
  void call.client.setScreen(true);
  await call.requests[2]!.grant();
  assert.deepEqual(call.open(), ["built-in", "camera", "tab", "tab's sound", "wake lock"]);
  return call;
}

type Call = Awaited<ReturnType<typeof joinCall>>;

/** The ways in which a call that was connected is given up. */
const waysToLoseACall: Record<string, (call: Call) => void> = {
  "the server closes it for good": (call) => call.sockets[0]!.drop(1008),
  "the server reports an error": (call) => call.sockets[0]!.receive({ error: "room is full" }),
  "ten attempts to reconnect fail": (call) => {
    call.sockets[0]!.drop(1006);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      assert.equal(call.snapshot.status, "reconnecting");
      call.endDelay();
      call.sockets[attempt]!.drop(1006);
    }
  },
};

for (const [way, lose] of Object.entries(waysToLoseACall)) {
  test(`a call lets go of everything when ${way}`, async (context) => {
    const call = await joinWithEverything(context);
    call.speak();
    assert.equal(call.snapshot.speaking, true);
    lose(call);

    assert.deepEqual(call.open(), []);
    assert.equal(call.ticking.size, 0);
    const { status, error, video, screen, speaking, localVideoStream, localScreenStream } =
      call.snapshot;
    assert.equal(status, "error");
    assert.ok(error);
    assert.deepEqual([video, screen, speaking], [false, false, false]);
    assert.deepEqual([localVideoStream, localScreenStream], [null, null]);

    // Samples that were on their way when the microphone was switched off.
    call.speak();
    assert.equal(call.snapshot.speaking, false);
  });
}

test("a call to a machine that cannot exist lets go of everything", async (context) => {
  const page = openPage(context);
  void page.client.connect("custom:room", { source: "No machine" });
  await settled();
  await page.requests[0]!.grant();
  await page.wakeLocks[0]!.grant();
  assert.equal(page.snapshot.status, "error");
  assert.equal(page.sockets.length, 0);
  assert.deepEqual(page.open(), []);
  assert.equal(page.ticking.size, 0);
});

test("only a click on Reconnect opens anything again after a call was given up", async (context) => {
  const call = await joinWithEverything(context);
  call.sockets[0]!.drop(1008);

  call.mediaDevices.dispatchEvent(new Event("devicechange"));
  call.document.dispatchEvent(new Event("visibilitychange"));
  call.window.dispatchEvent(new Event("online"));
  call.client.setMuted(true);
  call.client.setMuted(false);
  void call.client.setAudioInputDevice("headset");
  void call.client.setVideoInputDevice("webcam");
  void call.client.setVideo(true);
  void call.client.setScreen(true);
  await settled();
  assert.equal(call.requests.length, 3);
  assert.equal(call.wakeLocks.length, 1);
  assert.equal(call.sockets.length, 1);
  assert.equal(call.snapshot.status, "error");
  assert.ok(call.snapshot.error);
  assert.equal(call.snapshot.micNotice, null);

  // A double click.
  call.client.reconnect();
  call.client.reconnect();
  await call.requests[3]!.grant();
  assert.equal(call.sockets.length, 2);
  await call.wakeLocks[1]!.grant();
  call.sockets[1]!.admit();
  await settled();
  assert.equal(call.snapshot.status, "connected");
  assert.equal(call.requests.length, 4);
  assert.deepEqual(call.heard(), ["headset"]);
  assert.deepEqual(call.open(), ["headset", "wake lock"]);
  assert.equal(call.ticking.size, 1);
});

test("Reconnect does without a microphone that was unplugged in the meantime", async (context) => {
  const call = await joinCall(context);
  void call.client.setAudioInputDevice("headset");
  await call.requests[1]!.grant();
  call.sockets[0]!.drop(1008);
  call.client.reconnect();
  assert.equal(call.requests[2]!.deviceId, "headset");
  assert.equal(call.requests[2]!.exact, false);
});

test("Reconnect leaves the microphone of a muted caller off", async (context) => {
  const call = await joinCall(context);
  call.sockets[0]!.drop(1008);
  call.client.setMuted(true);
  call.client.reconnect();
  await settled();
  assert.equal(call.sockets.length, 2);
  assert.equal(call.requests.length, 1);
  assert.deepEqual(call.open(), []);
});

test("Reconnect does not send what was recorded before the call was given up", async (context) => {
  const call = await joinCall(context);
  call.sockets[0]!.bufferedAmount = 1024 * 1024;
  for (let block = 0; block < 20; block += 1) call.speak();
  call.sockets[0]!.receive({ error: "room is full" });
  call.client.reconnect();
  await call.requests[1]!.grant();
  call.sockets[1]!.admit();
  // Too little for a packet of its own, but it sends what is queued.
  call.speak();
  assert.ok(call.sockets[1]!.sent.every((sent) => typeof sent === "string"));
});

test("what is granted only after the call was given up is switched off again", async (context) => {
  const call = await joinCall(context);
  call.unplug("built-in");
  assert.ok(call.snapshot.micNotice);
  void call.client.setVideo(true);
  void call.client.setScreen(true);
  call.sockets[0]!.drop(1008);
  assert.equal(call.snapshot.micNotice, null);
  for (const { grant } of [...call.requests.slice(1), ...call.wakeLocks]) await grant();
  assert.equal(call.requests.length, 4);
  assert.deepEqual(call.open(), []);
  assert.equal(call.ticking.size, 0);
  assert.equal(call.snapshot.status, "error");
});

test("a call lets the screen sleep even when two requests to keep it on overlapped", async (context) => {
  const call = await joinCall(context);
  call.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(call.wakeLocks.length, 2);
  for (const { grant } of call.wakeLocks) await grant();
  call.sockets[0]!.drop(1008);
  assert.deepEqual(call.open(), []);
});

test("Reconnect joins although the browser does not answer for the microphone", async (context) => {
  const call = await joinCall(context);
  call.sockets[0]!.drop(1008);
  call.client.reconnect();
  assert.equal(call.sockets.length, 2);
  call.sockets[1]!.admit();
  assert.equal(call.snapshot.status, "connected");
  assert.match(call.snapshot.micNotice ?? "", /^Waiting for the microphone — nobody can hear you/);

  call.client.setMuted(true);
  call.client.setMuted(false);
  await call.requests[2]!.grant();
  assert.deepEqual(call.heard(), ["built-in"]);
  assert.equal(call.snapshot.micNotice, null);
});

test("a microphone refused after Reconnect leaves the caller in the call, muted", async (context) => {
  const call = await joinCall(context);
  call.sockets[0]!.drop(1008);
  call.client.reconnect();
  call.sockets[1]!.admit();
  assert.equal(call.told().muted, false);
  await call.requests[1]!.refuse();
  assert.equal(call.snapshot.status, "connected");
  assert.equal(call.told().muted, true);
  assert.match(call.snapshot.micNotice ?? "", /you are muted/);
});

const waysToEndAReconnect: Record<string, (call: Call) => void> = {
  "the caller has left": (call) => call.client.disconnect(),
  "the call was given up again": (call) => call.sockets[1]!.drop(1008),
};

for (const [way, end] of Object.entries(waysToEndAReconnect)) {
  test(`what Reconnect asked for is switched off again when ${way}`, async (context) => {
    const call = await joinCall(context);
    call.sockets[0]!.drop(1008);
    call.client.reconnect();
    end(call);
    await call.requests[1]!.grant();
    for (const { grant } of call.wakeLocks) await grant();
    assert.deepEqual(call.open(), []);
    assert.equal(call.ticking.size, 0);
    assert.ok(call.sockets.every((socket) => socket.readyState === 3));
  });
}

test("leaving before the microphone was asked for does not ask for it", async (context) => {
  const page = openPage(context);
  void page.client.connect("custom:room");
  page.client.disconnect();
  await settled();
  assert.equal(page.requests.length, 0);
});

test("a call that is still trying to reconnect does so at once when the network returns", async (context) => {
  const call = await joinCall(context);
  call.sockets[0]!.drop(1006);
  call.window.dispatchEvent(new Event("online"));
  assert.equal(call.sockets.length, 2);
  assert.equal(call.requests.length, 1);
  assert.deepEqual(call.heard(), ["built-in"]);
});

/** Joins a call without a microphone. The first share with sound then has to build the audio graph. */
async function joinWithoutMicrophone(context: TestContext) {
  const page = openPage(context);
  const joined = page.client.connect("custom:room");
  await settled();
  await page.requests[0]!.refuse();
  await joined;
  page.sockets[0]!.admit();
  return page;
}

/** What a share waits for after somebody has picked it and before the room sees it. */
const waitsOfAShare: Record<string, (call: Call) => () => Promise<void>> = {
  "its sound is connected": (call) => call.holdGraph(),
  "its first picture": (call) => call.holdPicture(),
};

for (const [wait, hold] of Object.entries(waitsOfAShare)) {
  test(`a share that is replaced before ${wait} does not end the next one`, async (context) => {
    const call = await joinWithoutMicrophone(context);
    const finishFirst = hold(call);
    void call.client.setScreen(true);
    await call.requests[1]!.grant("tab");
    void call.client.setScreen(true);
    await call.requests[2]!.grant("window");
    await finishFirst();
    assert.deepEqual(call.open(), ["window", "window's sound"]);
    assert.deepEqual(call.heard(), ["window's sound"]);
    const shown = call.snapshot.localScreenStream?.getVideoTracks()[0];
    assert.equal(shown?.getSettings().deviceId, "window");
    assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);
    // The timers of the playout and of one share.
    assert.equal(call.ticking.size, 2);

    void call.client.setScreen(false);
    assert.deepEqual(call.open(), []);
    assert.deepEqual([call.snapshot.screen, call.told().screen], [false, false]);
    assert.equal(call.ticking.size, 1);
  });

  test(`a share that ends before ${wait} does not start after all`, async (context) => {
    const call = await joinWithoutMicrophone(context);
    const finish = hold(call);
    void call.client.setScreen(true);
    await call.requests[1]!.grant("tab");
    call.unplug("tab");
    await finish();
    assert.deepEqual(call.open(), []);
    assert.deepEqual([call.snapshot.screen, call.told().screen], [false, false]);
    assert.equal(call.ticking.size, 1);
    // Only the sound of a share is sent for a caller who is muted.
    for (let block = 0; block < 20; block += 1) call.speak();
    assert.ok(call.sockets[0]!.sent.every((sent) => typeof sent === "string"));
  });

  test(`a share goes on although the next one was refused before ${wait}, and the page says why`, async (context) => {
    const call = await joinWithoutMicrophone(context);
    const finishFirst = hold(call);
    void call.client.setScreen(true);
    await call.requests[1]!.grant("tab");
    void call.client.setScreen(true);
    await call.requests[2]!.refuse();
    await finishFirst();
    assert.deepEqual(call.open(), ["tab", "tab's sound"]);
    assert.deepEqual(call.heard(), ["tab's sound"]);
    assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);
    assert.match(call.snapshot.error ?? "", /^Could not capture the selected screen/);

    void call.client.setScreen(true);
    await call.requests[3]!.grant("window");
    assert.deepEqual(call.open(), ["window", "window's sound"]);
    assert.equal(call.snapshot.error, null);
  });
}

test("a picker stays open when the share before it ends, but not after Stop share", async (context) => {
  const call = await joinCall(context);
  const startPicture = call.holdPicture();
  void call.client.setScreen(true);
  await call.requests[1]!.grant("tab");
  void call.client.setScreen(true);
  await startPicture();
  assert.equal(call.told().screen, true);
  // Somebody closes the tab that is shared.
  call.unplug("tab");
  assert.deepEqual(call.open(), ["built-in"]);
  assert.deepEqual([call.snapshot.screen, call.told().screen], [false, false]);
  await call.requests[2]!.grant("window");
  assert.deepEqual(call.open(), ["built-in", "window", "window's sound"]);
  assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);

  void call.client.setScreen(true);
  void call.client.setScreen(false);
  await call.requests[3]!.grant("tab");
  assert.deepEqual(call.open(), ["built-in"]);
  assert.deepEqual([call.snapshot.screen, call.told().screen], [false, false]);
});

/** What browsers say when somebody closes a picker. */
const closedPicker = {
  Chrome: "Permission denied by user",
  Firefox: "The request is not allowed by the user agent or the platform in the current context.",
  Safari:
    "The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.",
};

for (const [browser, message] of Object.entries(closedPicker)) {
  test(`what is picked in the first of two pickers is shared, also after the second is closed (${browser})`, async (context) => {
    const call = await joinCall(context);
    // A double click on Share screen.
    void call.client.setScreen(true);
    void call.client.setScreen(true);
    await call.requests[1]!.grant("tab");
    assert.deepEqual(call.open(), ["built-in", "tab", "tab's sound"]);
    assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);

    await call.requests[2]!.refuse("NotAllowedError", message);
    assert.deepEqual(call.open(), ["built-in", "tab", "tab's sound"]);
    assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);
    assert.equal(call.snapshot.error, null);
  });
}

test("a screen that macOS keeps from the browser is not taken for a closed picker", async (context) => {
  const call = await joinCall(context);
  void call.client.setScreen(true);
  // The text of Chrome. The other browsers do not tell the two apart.
  await call.requests[1]!.refuse("NotAllowedError", "Permission denied by system");
  assert.match(call.snapshot.error ?? "", /^Screen recording permission was denied by the OS/);
});

test("what is picked in the first of two pickers is shared although the second request has failed", async (context) => {
  const call = await joinCall(context);
  void call.client.setScreen(true);
  void call.client.setScreen(true);
  await call.requests[2]!.refuse();
  await call.requests[1]!.grant("tab");
  assert.deepEqual(call.open(), ["built-in", "tab", "tab's sound"]);
  assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);
  assert.equal(call.snapshot.error, null);
});

test("a pick in each of three pickers replaces the one before it", async (context) => {
  const call = await joinCall(context);
  for (let click = 0; click < 3; click += 1) void call.client.setScreen(true);
  for (const [picker, surface] of ["tab", "window", "monitor"].entries()) {
    await call.requests[picker + 1]!.grant(surface);
    assert.deepEqual(call.open(), ["built-in", surface, `${surface}'s sound`]);
  }
});

for (const answer of ["grant", "refuse"] as const) {
  test(`the first of two pickers changes nothing after a pick in the second (${answer})`, async (context) => {
    const call = await joinCall(context);
    void call.client.setScreen(true);
    void call.client.setScreen(true);
    await call.requests[2]!.grant("window");
    await call.requests[1]![answer]();
    assert.deepEqual(call.open(), ["built-in", "window", "window's sound"]);
    assert.deepEqual([call.snapshot.screen, call.told().screen], [true, true]);
    assert.equal(call.snapshot.error, null);
  });
}

test("the page says why a pick in the first of two pickers could not be shared", async (context) => {
  const call = await joinCall(context);
  void call.client.setScreen(true);
  void call.client.setScreen(true);
  await call.requests[1]!.refuse();
  assert.match(call.snapshot.error ?? "", /^Could not capture the selected screen/);
  await call.requests[2]!.refuse("NotAllowedError");
  assert.match(call.snapshot.error ?? "", /^Could not capture the selected screen/);
});

test("a share that fails only after the pick says why", async (context) => {
  const call = await joinCall(context);
  call.document.createElement = () => {
    throw new Error("No element for the picture");
  };
  void call.client.setScreen(true);
  await call.requests[1]!.grant();
  assert.equal(call.snapshot.error, "No element for the picture");
});

test("a camera that cannot be opened leaves the one in use on, and the menu shows that one", async (context) => {
  const call = await joinCall(context, { withVideo: true });
  await call.requests[1]!.grant();
  assert.equal(call.snapshot.videoInputDeviceId, "camera");
  void call.client.setVideoInputDevice("webcam");
  assert.equal(call.requests[2]!.deviceId, "webcam");
  await call.requests[2]!.refuse();
  assert.equal(call.snapshot.videoInputDeviceId, "camera");
  assert.match(call.snapshot.error ?? "", /^Camera is currently in use by another application/);
  assert.deepEqual(call.open(), ["built-in", "camera"]);
  assert.deepEqual([call.snapshot.video, call.told().video], [true, true]);

  void call.client.setVideoInputDevice("capture card");
  await call.requests[3]!.grant();
  assert.equal(call.snapshot.videoInputDeviceId, "capture card");
  assert.equal(call.snapshot.error, null);
  assert.deepEqual(call.open(), ["built-in", "capture card"]);

  // With the camera off, a choice opens nothing. It is what Camera asks for next, and it stays when
  // that fails, because there is no other camera to go back to.
  void call.client.setVideo(false);
  void call.client.setVideoInputDevice("webcam");
  assert.equal(call.requests.length, 4);
  void call.client.setVideo(true);
  await call.requests[4]!.refuse();
  assert.equal(call.snapshot.videoInputDeviceId, "webcam");
  assert.deepEqual([call.snapshot.video, call.told().video], [false, false]);

  // The page has only called it busy, so the default camera must not take its place yet.
  void call.client.setVideo(true);
  await call.requests[5]!.refuse("OverconstrainedError");
  assert.equal(call.requests.length, 6);
});

for (const answer of ["grant", "refuse"] as const) {
  for (const order of ["before", "after"] as const) {
    test(`the page shows the camera that is on after another was chosen while it started (${answer} ${order} its first picture)`, async (context) => {
      const call = await joinCall(context, { withVideo: true });
      await call.requests[1]!.grant();
      const startPicture = call.holdPicture();
      void call.client.setVideoInputDevice("webcam");
      await call.requests[2]!.grant();
      void call.client.setVideoInputDevice("capture card");
      if (order === "after") {
        await startPicture();
        assert.deepEqual(call.open(), ["built-in", "webcam"]);
        assert.equal(call.snapshot.videoInputDeviceId, "capture card");
      }
      await call.requests[3]![answer]();
      if (order === "before") await startPicture();

      const camera = answer === "grant" ? "capture card" : "webcam";
      assert.deepEqual(call.open(), ["built-in", camera]);
      assert.equal(call.snapshot.videoInputDeviceId, camera);
      const shown = call.snapshot.localVideoStream?.getVideoTracks()[0];
      assert.equal(shown?.getSettings().deviceId, camera);
      assert.deepEqual([call.snapshot.video, call.told().video], [true, true]);
      // The reason stays when the camera in use starts only after the refusal.
      assert.equal(call.snapshot.error === null, answer === "grant");
      // The timers of the playout and of one camera.
      assert.equal(call.ticking.size, 2);
    });
  }
}

test("a camera chosen while the first one starts is asked for", async (context) => {
  const call = await joinCall(context);
  const startPicture = call.holdPicture();
  void call.client.setVideo(true);
  await call.requests[1]!.grant();
  void call.client.setVideoInputDevice("webcam");
  assert.equal(call.requests.length, 3);
  assert.equal(call.requests[2]!.deviceId, "webcam");
  await startPicture();
  await call.requests[2]!.grant();
  assert.deepEqual(call.open(), ["built-in", "webcam"]);
  assert.equal(call.snapshot.videoInputDeviceId, "webcam");
});

/** The ways in which a call waits for the browser to open a camera while none is on. */
const waitsForACamera: Record<string, (call: Call) => Promise<void>> = {
  "the first one": async (call) => void call.client.setVideo(true),
  "the replacement of an unplugged one": async (call) => {
    void call.client.setVideo(true);
    await call.requests[1]!.grant();
    void call.client.setVideoInputDevice("webcam");
    call.unplug("camera");
  },
};

for (const [awaited, begin] of Object.entries(waitsForACamera)) {
  for (const answer of ["grant", "refuse"] as const) {
    test(`a camera chosen while the browser opens ${awaited} comes on instead (${answer})`, async (context) => {
      const call = await joinCall(context);
      await begin(call);
      const before = call.requests.length;
      void call.client.setVideoInputDevice("capture card");
      // The answer that no longer counts leaves the request for the chosen camera open, so that the
      // next choice replaces it as well.
      await call.requests[before - 1]![answer]();
      void call.client.setVideoInputDevice("headset camera");
      assert.deepEqual(
        call.requests.slice(before).map((request) => request.deviceId),
        ["capture card", "headset camera"],
      );
      await call.requests[before]!.grant();
      assert.deepEqual(call.open(), ["built-in"]);
      assert.equal(call.snapshot.error, null);

      await call.requests[before + 1]!.grant();
      assert.deepEqual(call.open(), ["built-in", "headset camera"]);
      assert.equal(call.snapshot.videoInputDeviceId, "headset camera");
      assert.deepEqual([call.snapshot.video, call.told().video], [true, true]);
    });
  }
}

/** The ways in which the camera of a call is off, with no request left that counts. */
const waysToHaveNoCamera: Record<string, (call: Call) => Promise<void> | void> = {
  "it was refused": (call) => call.requests[1]!.refuse(),
  "it was unplugged": async (call) => {
    await call.requests[1]!.grant();
    call.unplug("camera");
  },
  "it was switched off while the browser opened another": async (call) => {
    await call.requests[1]!.grant();
    void call.client.setVideoInputDevice("capture card");
    void call.client.setVideo(false);
  },
  "the call was given up while the browser opened it": (call) => {
    call.sockets[0]!.drop(1008);
    call.client.reconnect();
  },
};

for (const [way, lose] of Object.entries(waysToHaveNoCamera)) {
  test(`choosing a camera opens none after ${way}`, async (context) => {
    const call = await joinCall(context, { withVideo: true });
    await lose(call);
    const before = call.requests.length;
    void call.client.setVideoInputDevice("webcam");
    assert.equal(call.requests.length, before);
    assert.equal(call.snapshot.videoInputDeviceId, "webcam");
  });
}

test("the camera chosen last comes on when the one before it is unplugged, but not after it was switched off", async (context) => {
  const call = await joinCall(context, { withVideo: true });
  await call.requests[1]!.grant();
  void call.client.setVideoInputDevice("webcam");
  call.unplug("camera");
  assert.deepEqual([call.snapshot.video, call.told().video], [false, false]);
  assert.equal(call.snapshot.videoInputDeviceId, "webcam");
  assert.equal(call.snapshot.error, null);
  await call.requests[2]!.grant();
  assert.deepEqual(call.open(), ["built-in", "webcam"]);
  assert.deepEqual([call.snapshot.video, call.told().video], [true, true]);

  void call.client.setVideoInputDevice("capture card");
  void call.client.setVideo(false);
  await call.requests[3]!.grant();
  assert.deepEqual(call.open(), ["built-in"]);
  assert.deepEqual([call.snapshot.video, call.told().video], [false, false]);
});

/** Joins a call and switches from the default camera, "camera", to a chosen one, "webcam". */
async function joinWithWebcam(context: TestContext) {
  const call = await joinCall(context, { withVideo: true });
  await call.requests[1]!.grant();
  void call.client.setVideoInputDevice("webcam");
  await call.requests[2]!.grant();
  assert.deepEqual(call.open(), ["built-in", "webcam"]);
  return call;
}

/** What the page says before it lets the default camera stand in for the chosen one. */
const offersTheDefault = /^The chosen camera is not connected\..* click Camera to use the default/;

/** Unplugs the webcam while it is off, when it has no track that could end, and clicks Camera. */
async function missTheWebcam(call: Call, reason: string) {
  void call.client.setVideo(false);
  void call.client.setVideo(true);
  await call.requests[3]!.refuse(reason);
  // Nobody has asked for another camera yet.
  assert.equal(call.requests.length, 4);
}

/** The ways in which a call loses its webcam, which the page says in each of them. */
const waysToLoseTheWebcam: Record<string, (call: Call) => Promise<void> | void> = {
  "it was unplugged in use": (call) => {
    call.unplug("webcam");
    assert.match(call.snapshot.error ?? "", offersTheDefault);
  },
  "a click did not find it": async (call) => {
    await missTheWebcam(call, "OverconstrainedError");
    assert.match(call.snapshot.error ?? "", offersTheDefault);
  },
  "a click found no camera at all": async (call) => {
    await missTheWebcam(call, "NotFoundError");
    assert.equal(call.snapshot.error, "No camera device was found.");
  },
  "it left with a dock that had the network as well": (call) => {
    call.unplug("webcam");
    assert.match(call.snapshot.error ?? "", offersTheDefault);
    call.sockets[0]!.drop(1006);
    call.endDelay();
    call.sockets[1]!.admit();
    // Nobody may have seen the message before the call came back and took it off the page.
    assert.equal(call.snapshot.error, null);
  },
};

for (const [way, lose] of Object.entries(waysToLoseTheWebcam)) {
  test(`Camera brings back a chosen camera that is connected again after ${way}`, async (context) => {
    const call = await joinWithWebcam(context);
    await lose(call);
    const before = call.requests.length;
    void call.client.setVideo(true);
    // Browsers may prefer another camera to one that is not asked for exactly.
    assert.deepEqual(
      [call.requests[before]!.deviceId, call.requests[before]!.exact],
      ["webcam", true],
    );
    await call.requests[before]!.grant();
    assert.deepEqual(call.open(), ["built-in", "webcam"]);
    assert.equal(call.snapshot.videoInputDeviceId, "webcam");
    assert.equal(call.snapshot.error, null);
    assert.deepEqual([call.snapshot.video, call.told().video], [true, true]);
  });

  test(`Camera uses the default one, and the page says so, while a chosen one is gone after ${way}`, async (context) => {
    const call = await joinWithWebcam(context);
    await lose(call);
    assert.deepEqual(call.open(), ["built-in"]);
    assert.deepEqual([call.snapshot.video, call.told().video], [false, false]);
    const before = call.requests.length;
    void call.client.setVideo(true);
    await call.requests[before]!.refuse("OverconstrainedError");
    assert.equal(call.requests[before + 1]!.deviceId, undefined);
    await call.requests[before + 1]!.grant();
    assert.deepEqual(call.open(), ["built-in", "camera"]);
    assert.equal(call.snapshot.videoInputDeviceId, "camera");
    assert.match(call.snapshot.error ?? "", /was not connected, so another one was used/);
    assert.deepEqual([call.snapshot.video, call.told().video], [true, true]);

    // The camera that stood in is the chosen one from now on, and has to be missed in its own right.
    void call.client.setVideo(false);
    void call.client.setVideo(true);
    assert.equal(call.requests[before + 2]!.deviceId, "camera");
    await call.requests[before + 2]!.refuse("OverconstrainedError");
    assert.equal(call.requests.length, before + 3);
    assert.match(call.snapshot.error ?? "", offersTheDefault);
  });
}

/** What makes the answer to the last click on Camera count no more. */
const waysToDropAClick: Record<string, (call: Call) => void> = {
  "the caller has left": (call) => call.client.disconnect(),
  "the camera was switched off": (call) => void call.client.setVideo(false),
  "another one was chosen": (call) => void call.client.setVideoInputDevice("capture card"),
};

for (const [way, drop] of Object.entries(waysToDropAClick)) {
  test(`a lost camera is not replaced after ${way}`, async (context) => {
    const call = await joinWithWebcam(context);
    call.unplug("webcam");
    void call.client.setVideo(true);
    drop(call);
    const before = call.requests.length;
    await call.requests[3]!.refuse("OverconstrainedError");
    assert.equal(call.requests.length, before);
  });
}

test("a lost camera that is back but in use elsewhere is not replaced", async (context) => {
  const call = await joinWithWebcam(context);
  call.unplug("webcam");
  void call.client.setVideo(true);
  await call.requests[3]!.refuse("NotReadableError");
  assert.equal(call.requests.length, 4);
  assert.match(call.snapshot.error ?? "", /^Camera is currently in use by another application/);
});

test("nothing is said of another camera when the default one is the chosen one, which is back", async (context) => {
  const call = await joinWithWebcam(context);
  call.unplug("webcam");
  void call.client.setVideo(true);
  await call.requests[3]!.refuse("NotFoundError");
  await call.requests[4]!.grant("webcam");
  assert.equal(call.snapshot.videoInputDeviceId, "webcam");
  assert.equal(call.snapshot.error, null);
});

test("a click from before the camera was lost does not open the default one", async (context) => {
  const call = await joinCall(context);
  call.holdPicture();
  void call.client.setVideo(true);
  await call.requests[1]!.grant();
  // Without a picture the page still shows the camera as off.
  void call.client.setVideo(true);
  call.unplug("camera");
  await call.requests[2]!.refuse("OverconstrainedError");
  assert.equal(call.requests.length, 3);
  assert.match(call.snapshot.error ?? "", offersTheDefault);
});

test("the default camera does not stand in for one that was chosen after the loss", async (context) => {
  const call = await joinWithWebcam(context);
  call.unplug("webcam");
  void call.client.setVideoInputDevice("capture card");
  assert.equal(call.snapshot.error, null);
  void call.client.setVideo(true);
  assert.equal(call.requests[3]!.deviceId, "capture card");
  await call.requests[3]!.refuse("OverconstrainedError");
  assert.equal(call.requests.length, 4);
  assert.equal(call.snapshot.videoInputDeviceId, "capture card");
  assert.match(call.snapshot.error ?? "", offersTheDefault);
});

test("a new choice is not taken for the camera that was replaced", async (context) => {
  const call = await joinWithWebcam(context);
  call.unplug("webcam");
  void call.client.setVideo(true);
  await call.requests[3]!.refuse("OverconstrainedError");
  await call.requests[4]!.grant();
  void call.client.setVideo(false);
  assert.match(call.snapshot.error ?? "", /another one was used/);
  void call.client.setVideoInputDevice("capture card");
  assert.equal(call.snapshot.error, null);
});

for (const reason of ["OverconstrainedError", "NotFoundError"]) {
  test(`choosing a camera that is not there leaves the one in use on, and the page says so (${reason})`, async (context) => {
    const call = await joinWithWebcam(context);
    void call.client.setVideoInputDevice("capture card");
    await call.requests[3]!.refuse(reason);
    assert.deepEqual(call.open(), ["built-in", "webcam"]);
    assert.equal(call.snapshot.videoInputDeviceId, "webcam");
    assert.match(call.snapshot.error ?? "", /was not connected, so another one was used/);

    // The webcam is not lost, only the other one.
    void call.client.setVideo(false);
    void call.client.setVideo(true);
    await call.requests[4]!.refuse("OverconstrainedError");
    assert.equal(call.requests.length, 5);
  });
}

test("a caller who has chosen no camera hears of no other one", async (context) => {
  const call = await joinCall(context, { withVideo: true });
  await call.requests[1]!.refuse("NotFoundError");
  assert.equal(call.snapshot.error, "No camera device was found.");
  void call.client.setVideo(true);
  await call.requests[2]!.refuse("NotFoundError");
  assert.equal(call.requests.length, 3);

  void call.client.setVideo(true);
  await call.requests[3]!.grant();
  assert.deepEqual(call.open(), ["built-in", "camera"]);
  assert.equal(call.snapshot.error, null);
});
