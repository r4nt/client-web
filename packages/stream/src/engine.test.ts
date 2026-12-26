// The request-for-access half of the engine's state machine, against a stand-in wasm module:
// what the page shows while the host holds the request, and what each way it ends leaves.
//
// The engine uses constructor parameter properties, so `npm test` runs node with
// `--experimental-transform-types` rather than plain type stripping.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { english, useEnglish } from "./words.testing.ts";

useEnglish();

// The engine schedules its frame loop on construction; nothing here runs it.
globalThis.requestAnimationFrame = () => 0;

/** Every carrier dialled, in order: a WebTransport URL, or `ws <url>` for the bridge. */
const dialled: string[] = [];
/** What the next WebTransport does: never answer, refuse to be made, or fail before it opens. */
let transport: "silent" | "refuse" | "fail" = "silent";
/** What the plane's `/mgmt` answers `GET /api/v1/webtransport` with; `null` refuses the session. */
let mgmt: string | null = null;
/** Hosts whose first handshake completes: the race's probe opens, the session's dial waits. */
const opens = new Set<string>();
const opened = new Set<string>();
/** How long a host in `opens` takes to answer its first handshake, in ms; at once when unset. */
const openAfter = new Map<string, number>();
/** The round trip a host's connection measures, in ms; none told when unset. */
const measured = new Map<string, number>();
class FakeTransport {
  ready: Promise<unknown>;
  private readonly host: string;
  closed = new Promise<never>(() => {});
  private readonly reply: string | null;
  constructor(url: string) {
    if (transport === "refuse") throw new TypeError("refused");
    dialled.push(url);
    this.reply = url.endsWith("/mgmt") ? mgmt : null;
    if (url.endsWith("/mgmt")) {
      this.host = new URL(url).hostname;
      this.ready = this.reply === null ? Promise.reject(new Error("no plane")) : Promise.resolve();
      return;
    }
    const host = new URL(url).hostname;
    this.host = host;
    const first = opens.has(host) && !opened.has(host);
    if (first) opened.add(host);
    const after = openAfter.get(host);
    this.ready = first
      ? after === undefined
        ? Promise.resolve()
        : new Promise<void>((r) => setTimeout(r, after))
      : transport === "fail"
        ? Promise.reject(new Error("handshake failed"))
        : new Promise<never>(() => {});
  }
  /** One `200` with `reply` as its body, framed as the host's tunnel frames it. */
  async createBidirectionalStream() {
    const enc = new TextEncoder();
    const head = enc.encode(JSON.stringify({ s: 200, h: [["content-type", "application/json"]] }));
    const body = enc.encode(this.reply ?? "");
    const frame = new Uint8Array(4 + head.length + body.length);
    new DataView(frame.buffer).setUint32(0, head.length);
    frame.set(head, 4);
    frame.set(body, 4 + head.length);
    const readable = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(frame), c.close()) });
    return { readable, writable: new WritableStream<Uint8Array>() };
  }
  close() {}
  async getStats() {
    const rtt = measured.get(this.host);
    return rtt === undefined ? {} : { minRtt: rtt };
  }
}
/** The WebRTC path a dial opens beside its race, as a stand-in: `rtt` is what it measures, and
 *  what the engine did with it is counted. */
/** `late`: WebRTC comes up only after the dial stopped waiting to compare it, at `rtt`. */
function stubRtc(engine: object, rtt: number | null, late = false) {
  const seen = { adopted: 0, dropped: 0 };
  Object.assign(engine, {
    probeRtc: () => ({
      rtt: Promise.resolve(late ? null : rtt),
      opened: Promise.resolve(rtt),
      adopt: () => seen.adopted++,
      drop: () => seen.dropped++,
    }),
  });
  return seen;
}

/** A peer connection that never gets as far as an offer: enough to see WebRTC was chosen. */
class FakePeer {
  createDataChannel() {
    return { binaryType: "", readyState: "connecting", addEventListener() {}, close() {} };
  }
  addTransceiver() {}
  createOffer() {
    return new Promise<never>(() => {});
  }
  close() {}
}
/** The page server's bridge, opened or dropped by hand. */
const sockets: FakeSocket[] = [];
class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(url: string) {
    dialled.push(`ws ${url}`);
    sockets.push(this);
  }
  send() {}
  close() {}
}
Object.assign(globalThis, {
  WebTransport: FakeTransport,
  WebSocket: FakeSocket,
  RTCPeerConnection: FakePeer,
  location: { href: "https://page.example/" },
});
const flush = () => new Promise((r) => setImmediate(r));
/** Turns of the event loop until `done`, for WebCrypto, which answers off the main thread. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 5000 && !done(); i++) await flush();
};
/** Settle promises while `setTimeout` is mocked: `setImmediate` still runs. */
const flushMocked = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const { Engine, LOST_MS, MOVE_OPEN_MS } = await import("./engine.ts");
const { hostFingerprint, hosts } = await import("./pf-connect.ts");

const ORIGIN = "https://192.168.1.21:47990";
const DENIED = 0x64;
/** A 0.49 host's plane, as it publishes it, with the signatures a real host made. */
const PLANE = {
  port: 9778,
  expires_at: 4102444800,
  allow_pooling: false,
  ...(JSON.parse(readFileSync(new URL("./plane-attestation-vectors.json", import.meta.url), "utf8")) as {
    cert_hash_sha256: string;
    host_cert_der: string;
    browser_cert_der: string;
  }),
};

/** Core's tokens for the close codes these tests use, as `_pf_close_token_*` hand them over. */
const TOKENS: Record<number, string> = {
  0x42: "busy",
  0x51: "quit",
  0x60: "not-armed",
  0x64: "denied",
  0x68: "setup-failed",
  0x69: "access-expired",
  0x6d: "no-seat",
  0x6e: "seat-occupied",
  0x6f: "seat-unavailable",
  0x73: "path-shrank",
  0x74: "profile-locked",
  0x75: "pair-again",
};
/** Core's class for each close code these tests use, as `_pf_close_class` hands it over; the other
 *  codes here have a name of their own, `rejected`. */
const CLASSES: Record<number, number> = { [-2]: 5, [-1]: 5, 0: 3, 1: 4, 0x51: 4, 0x52: 2, 0x69: 6, 0x70: 4, 0x73: 5 };
/** The fake heap: what `_pf_device_fingerprint_hex` leaves at the one address `_malloc` hands
 *  out, then each token, at the offset `TOKEN_AT` keeps for its code. */
const HEAP = [...new TextEncoder().encode("4f2a91c307bed512".padEnd(64, "0"))];
const TOKEN_AT = new Map<number, [number, number]>();
for (const [code, token] of Object.entries(TOKENS)) {
  TOKEN_AT.set(Number(code), [HEAP.length, token.length]);
  HEAP.push(...new TextEncoder().encode(token));
}

/** An engine sitting in `kind` for `origin`, and the wasm exports it has called since. With
 *  `bridge`, the target offers the page server's WebSocket route. */
function engineIn(kind: "needs-pairing" | "ready", bridge?: string, origin = ORIGIN) {
  const calls: string[] = [];
  const base: Record<string, unknown> = {
    HEAPU8: Uint8Array.from(HEAP),
    _pf_close_token_ptr: (code: number) => TOKEN_AT.get(code)?.[0] ?? 0,
    _pf_close_token_len: (code: number) => TOKEN_AT.get(code)?.[1] ?? 0,
    _pf_close_class: (code: number) => CLASSES[code] ?? 7,
    _pf_quit_close_code: () => 0x51,
    stringToNewUTF8: () => 0,
    _malloc: () => 0,
    _free: () => {},
  };
  const mod = new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key as string];
      if (typeof key === "string" && key.startsWith("_pf_")) {
        return () => {
          calls.push(key);
          return 1;
        };
      }
      return undefined;
    },
  });
  // The constructor is private: `create()` loads the real module, which this test replaces.
  const Ctor = Engine as unknown as new (mod: unknown, opts: unknown) => import("./engine.ts").Engine;
  const engine = new Ctor(mod, { videoCanvas: {}, deviceName: "Safari on Mac" });
  Object.assign(engine, {
    origin,
    ...(bridge ? { target: { api: origin, plane: "192.168.1.21", bridge } } : {}),
    planeHost: "192.168.1.21",
    plane: PLANE,
    // What `connect` binds the credential to.
    boundHash: PLANE.cert_hash_sha256,
  });
  (engine as unknown as { set(s: unknown): void }).set({ kind, origin });
  return { engine, mod: base, calls };
}

/** The host's `Refused`, as `rust/session.rs` hands it over: its English, and the message it names. */
const refuse = (mod: Record<string, unknown>, code: number, english: string, id = "", params = {}) =>
  (mod.__pfOnRefused as (code: number, said: string) => void)(code, JSON.stringify({ english, id, params }));
const close = (mod: Record<string, unknown>, code: number, reason = "") =>
  (mod.__pfOnClosed as (code: number, reason: string) => void)(code, reason);

test("a denied request says why, and does not read as a forgotten pairing", () => {
  const { engine, mod, calls } = engineIn("needs-pairing");
  engine.requestAccess({ width: 1280, height: 720 });
  // The code the host's console shows beside the request: the fingerprint `4f 2a 91 c3 07 be d5 12 …`.
  assert.deepEqual(engine.current, { kind: "awaiting-approval", origin: ORIGIN, name: "Safari on Mac", code: "4F2A 91C3 07BE D512" });
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe", "asking dials the plane");

  refuse(mod, DENIED, "the request was denied on the host");
  assert.deepEqual(engine.current, {
    kind: "pair-refused",
    origin: ORIGIN,
    reason: "the request was denied on the host",
  });
  // The refused session goes, so the next dial starts from its own `Hello`.
  assert.ok(calls.includes("_pf_session_reset"));
  close(mod, DENIED);
  assert.equal(engine.current.kind, "pair-refused", "the transport's own close changes nothing");
});

test("a PIN the host refuses by its code alone ends the pairing in that code's sentence", () => {
  const { engine, mod } = engineIn("needs-pairing");
  engine.pair("1234");
  assert.equal(engine.current.kind, "pairing");
  // No sentence comes with the code: the host leaves the wording to the client.
  refuse(mod, 0x60, "");
  assert.deepEqual(engine.current, { kind: "pair-refused", origin: ORIGIN, reason: english("reject_not_armed") });
  close(mod, 0x60);
  assert.equal(engine.current.kind, "pair-refused", "the transport's own close changes nothing");
});

test("a pairing closed without a verdict ends, and does not stay on Pairing…", () => {
  const { engine, mod } = engineIn("needs-pairing");
  engine.pair("1234");
  // The host words a failed ceremony as a stream that couldn't start, which a pairing is not.
  refuse(mod, 0x68, "", "reject_setup_failed");
  assert.deepEqual(engine.current, { kind: "pair-refused", origin: ORIGIN, reason: english("pair_failed") });

  const lost = engineIn("needs-pairing");
  lost.engine.pair("1234");
  close(lost.mod, -1);
  assert.deepEqual(lost.engine.current, { kind: "pair-refused", origin: ORIGIN, reason: english("pair_failed") });
});

test("a verdict waiting in wasm wins over the close", async (t: TestContext) => {
  mgmt = JSON.stringify(PLANE);
  t.after(() => (mgmt = null));
  const { engine, mod, calls } = engineIn("needs-pairing");
  engine.pair("1234");
  (mod.__pfOnCtlReady as () => void)();
  await until(() => calls.includes("_pf_pair_begin"));
  // The tab is hidden, so no frame has read the host's `PairResult` before the host closes.
  mod._pf_cred_phase = () => 4;
  close(mod, 0);
  await flush();
  assert.deepEqual(engine.current, { kind: "paired", origin: ORIGIN });
});

test("a PIN goes out only once the plane's own copy is read, and pairing pins that copy", async (t: TestContext) => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  Object.assign(globalThis, { localStorage: storage });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
    mgmt = null;
  });
  const pairing = async (copy: string | null) => {
    mgmt = copy;
    const { engine, mod, calls } = engineIn("needs-pairing");
    // The plane as it reached the page, over nothing the ceremony proves: another key as identity.
    Object.assign(engine, { plane: { ...PLANE, host_cert_der: PLANE.browser_cert_der } });
    const first = dialled.length;
    engine.pair("1234");
    (mod.__pfOnCtlReady as () => void)();
    await until(() => calls.includes("_pf_pair_begin") || engine.current.kind !== "pairing");
    assert.ok(dialled.slice(first).includes("https://192.168.1.21:9778/mgmt"), "read over the plane");
    return { engine, mod, calls };
  };

  const silent = await pairing(null);
  assert.deepEqual(silent.engine.current, { kind: "pair-refused", origin: ORIGIN, reason: english("pair_failed") });
  assert.ok(!silent.calls.includes("_pf_pair_begin"), "no PIN without the copy");

  // Only the plane's holder answers over its hash: another hash is a plane rotated meanwhile.
  const other = await pairing(JSON.stringify({ ...PLANE, cert_hash_sha256: "ab".repeat(32) }));
  assert.deepEqual(other.engine.current, { kind: "pair-refused", origin: ORIGIN, reason: english("pair_failed") });
  assert.ok(!other.calls.includes("_pf_pair_begin"));
  assert.equal(hosts.fingerprint(ORIGIN), null, "nothing pinned");

  const forged = await pairing(JSON.stringify({ ...PLANE, cert_hash_sig: btoa("not a signature") }));
  assert.equal(forged.engine.current.kind, "untrusted", "an identity that doesn't sign the plane");
  assert.ok(!forged.calls.includes("_pf_pair_begin"));
  assert.equal(hosts.fingerprint(ORIGIN), null, "nothing pinned");

  const real = await pairing(JSON.stringify(PLANE));
  real.mod._pf_cred_phase = () => 4;
  (real.engine as unknown as { pumpCredential(): void }).pumpCredential();
  assert.deepEqual(real.engine.current, { kind: "paired", origin: ORIGIN });
  assert.equal(hosts.fingerprint(ORIGIN), await hostFingerprint(PLANE), "the identity the plane serves");
});

test("a knock the host admits, then turns away as busy, pins the host", () => {
  let pins = 0;
  const knock = (pending: number) => {
    const { engine, mod } = engineIn("needs-pairing");
    Object.assign(engine, { pinApproved: async () => void pins++ });
    mod._pf_session_pending = () => pending;
    engine.requestAccess({ width: 1280, height: 720 });
    return { engine, mod };
  };
  const admitted = knock(1);
  refuse(admitted.mod, 0x42, "", "reject_busy");
  assert.deepEqual(admitted.engine.current, { kind: "error", origin: ORIGIN, message: english("reject_busy") });
  assert.equal(pins, 1);

  // No `Pending` yet: the host admitted nothing, as when the request's signature fails.
  const early = knock(0);
  refuse(early.mod, 0x68, "", "reject_setup_failed");
  assert.equal(early.engine.current.kind, "pair-refused");
  assert.equal(pins, 1, "nothing pinned");
});

test("a cancelled request goes back to pairing, and its close is not an error", () => {
  const { engine, mod, calls } = engineIn("needs-pairing");
  engine.requestAccess({ width: 1280, height: 720 });
  engine.cancelRequest();
  assert.deepEqual(engine.current, { kind: "needs-pairing", origin: ORIGIN });
  assert.ok(calls.includes("_pf_wt_close"));
  close(mod, -1);
  assert.deepEqual(engine.current, { kind: "needs-pairing", origin: ORIGIN });
});

test("a door's redirect dials the seat's plane once, with the credential bound to it", () => {
  const { engine, mod, calls } = engineIn("ready");
  const bound: string[] = [];
  mod.stringToNewUTF8 = (s: string) => {
    bound.push(s);
    return 0;
  };
  engine.startStream({ width: 1280, height: 720 });
  assert.ok(dialled.includes("https://192.168.1.21:9778/probe"), "the door first");

  const seat = "ab".repeat(32);
  const redirect = mod.__pfOnRedirect as (port: number, certHash: string) => void;
  const before = calls.length;
  redirect(9784, seat);
  assert.ok(calls.slice(before).includes("_pf_wt_close"), "the door's connection is closed first");
  assert.ok(calls.includes("_pf_device_init"), "the credential binds to the seat's plane");
  assert.ok(bound.includes(seat));
  (mod.__pfOnDeviceReady as () => void)();
  assert.ok(dialled.includes("https://192.168.1.21:9784/probe"), "then the seat's own port");

  redirect(9785, seat);
  assert.deepEqual(
    engine.current,
    { kind: "error", origin: ORIGIN, message: english("browser_reply_unreadable") },
    "a second redirect ends the connect",
  );
});

test("a request for access offers every codec this browser decodes", () => {
  const { engine, mod } = engineIn("needs-pairing");
  const offers: number[] = [];
  mod._pf_session_codecs = (mask: number) => offers.push(mask);
  Object.assign(engine, { codecs: { mask: 0x07, tenBit: false }, refused: 0x02 });
  engine.requestAccess({ width: 5120, height: 1440 });
  assert.deepEqual(offers, [0x07], "the knock's Hello is the stream's, not H.264 alone");
});

test("a request for access a door redirects streams on the seat", async (t: TestContext) => {
  mgmt = JSON.stringify(PLANE);
  t.after(() => (mgmt = null));
  const { engine, mod, calls } = engineIn("needs-pairing");
  engine.requestAccess({ width: 1280, height: 720 });
  (mod.__pfOnCtlReady as () => void)();
  await until(() => calls.includes("_pf_session_hello"));
  assert.equal(engine.current.kind, "awaiting-approval");

  const before = calls.length;
  (mod.__pfOnRedirect as (port: number, certHash: string) => void)(9784, "ab".repeat(32));
  assert.equal(engine.current.kind, "starting", "admitted: the stream is on its way");
  assert.ok(calls.slice(before).includes("_pf_wt_close"), "the door's connection is closed first");
  (mod.__pfOnDeviceReady as () => void)();
  assert.equal(dialled.at(-1), "https://192.168.1.21:9784/probe", "then the seat's own port");
});

test("a connect left before its host answers says nothing afterwards", async () => {
  const { engine } = engineIn("ready");
  let answer = (_: Response) => {};
  const fetched = globalThis.fetch;
  globalThis.fetch = () => new Promise<Response>((resolve) => (answer = resolve));
  try {
    const connecting = engine.connect("https://192.168.1.30:47990");
    assert.equal(engine.current.kind, "reaching");
    engine.disconnect();
    answer(new Response(null, { status: 504 }));
    await connecting;
    assert.deepEqual(engine.current, { kind: "idle" }, "Cancel stays cancelled");
  } finally {
    globalThis.fetch = fetched;
  }
});

test("a new connect ends the last one's session and closes its carrier", () => {
  const { engine, calls } = engineIn("ready");
  engine.startStream({ width: 1280, height: 720 });
  let detached = 0;
  Object.assign(engine, { input: { detach: () => detached++ } });
  const fetched = globalThis.fetch;
  globalThis.fetch = () => new Promise<Response>(() => {});
  try {
    const before = calls.length;
    void engine.connect("https://192.168.1.32:47990");
    const since = calls.slice(before);
    assert.ok(since.includes("_pf_wt_close"), "the last carrier is closed");
    assert.ok(since.includes("_pf_session_reset"));
    assert.equal(detached, 1, "its input lets go of the host");
  } finally {
    engine.disconnect();
    globalThis.fetch = fetched;
  }
});

test("input turned off mid-stream lets go of the host", () => {
  const { engine } = engineIn("ready");
  let detached = 0;
  Object.assign(engine, { input: { detach: () => detached++, tune() {} } });
  engine.configure({ pointer: "capture", deadzone: 0.1 });
  assert.equal(detached, 0, "other options leave input attached");
  engine.configure({ captureInput: false });
  assert.equal(detached, 1);
  assert.equal((engine as unknown as { input: unknown }).input, null, "the frame loop builds a new pipe when it is back on");
});

test("a session the page can't read ends as a version mismatch, not a hang", () => {
  const { engine, mod, calls } = engineIn("ready");
  engine.startStream({ width: 1280, height: 720 });
  mod._pf_session_phase = () => 3;
  (engine as unknown as { updateSession(): void }).updateSession();
  assert.equal(engine.current.kind, "error");
  assert.equal((engine.current as { skew?: boolean }).skew, true);
  assert.ok(calls.includes("_pf_session_reset") && calls.includes("_pf_wt_close"));
});

test("a refusal the host words by id alone reads in the page's words", () => {
  const { engine, mod } = engineIn("ready");
  engine.startStream({ width: 1280, height: 720 });
  refuse(mod, 0x68, "", "reject_setup_failed");
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english("reject_setup_failed") });
});

test("a close with no words names no code", () => {
  for (const [code, said] of [[0x70, "ended_closed"], [-1, "ended_lost"]] as const) {
    const { engine, mod } = engineIn("ready");
    engine.startStream({ width: 1280, height: 720 });
    close(mod, code);
    assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english(said) }, `code ${code}`);
  }
});

test("a close the host sends by code alone reads in core's sentence for it", () => {
  for (const [code, id] of [[0x42, "reject_busy"], [0x75, "reject_pair_again"], [0x68, "reject_setup_failed"]] as const) {
    const { engine, mod } = engineIn("ready");
    engine.startStream({ width: 1280, height: 720 });
    close(mod, code);
    assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english(id) }, `code ${code}`);
  }
});

test("a browser without WebTransport and no bridge is told so", (t: TestContext) => {
  t.after(() => Object.assign(globalThis, { WebTransport: FakeTransport }));
  Reflect.deleteProperty(globalThis, "WebTransport");
  const { engine } = engineIn("ready");
  engine.startStream({ width: 1280, height: 720 });
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english("browser_wt_refused") });
});

test("an approval whose seat isn't up ends paired, not refused", async () => {
  const { engine, mod } = engineIn("needs-pairing");
  engine.requestAccess({ width: 1280, height: 720 });
  refuse(mod, 0x6f, "that profile's seat isn't available on this host");
  close(mod, 0x6f);
  assert.deepEqual(engine.current, { kind: "paired", origin: ORIGIN }, "the transport's close changes nothing");
});

test("a known device's request refused at placement ends paired, with no Pending", async () => {
  const { engine, mod } = engineIn("needs-pairing");
  engine.requestAccess({ width: 1280, height: 720 });
  mod._pf_session_pending = () => 0;
  refuse(mod, 0x74, "that profile is locked");
  close(mod, 0x74);
  assert.deepEqual(engine.current, { kind: "paired", origin: ORIGIN });
});

const BRIDGED = `ws wss://page.example/w/abc?port=9778&hash=${PLANE.cert_hash_sha256}`;
const dial = (engine: object) => (engine as { dial(): void }).dial();

test("a WebTransport the browser refuses gives way to the bridge", async (t: TestContext) => {
  t.after(() => (transport = "silent"));
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/refuse");
  transport = "refuse";
  engine.startStream({ width: 1280, height: 720 });
  await flush();
  assert.equal(dialled.at(-1), BRIDGED);
  assert.equal(engine.current.kind, "starting");
});

test("a WebTransport that fails before it opens gives way to the bridge", async (t: TestContext) => {
  t.after(() => (transport = "silent"));
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/fail");
  transport = "fail";
  engine.startStream({ width: 1280, height: 720 });
  await flush();
  assert.equal(dialled.at(-1), BRIDGED);
  assert.equal(engine.current.kind, "starting", "no error on the way");
});

test("a silent WebTransport gives way after three seconds, and only with a bridge", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/silent");
  engine.startStream({ width: 1280, height: 720 });
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe");
  t.mock.timers.tick(2999);
  await flushMocked();
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe");
  t.mock.timers.tick(1);
  await flushMocked();
  assert.equal(dialled.at(-1), BRIDGED);

  const direct = engineIn("ready", undefined, "https://192.168.1.40:47990");
  direct.engine.startStream({ width: 1280, height: 720 });
  t.mock.timers.tick(10_000);
  await flushMocked();
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe", "no bridge, no fallback");
  assert.equal(direct.engine.current.kind, "error", "and says no path answered");
});

test("the bridge is remembered for the origin, and forgotten when it fails", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { engine, calls } = engineIn("needs-pairing", "w/abc", "https://page.example/h/hint");
  const first = dialled.length;
  engine.pair("1234");
  t.mock.timers.tick(3000);
  await flushMocked();
  sockets.at(-1)!.readyState = 1;
  sockets.at(-1)!.onopen!();
  // The page server's copy of the plane is the one pinned: nothing is read over `/mgmt`.
  await until(() => calls.includes("_pf_pair_begin"));
  assert.ok(calls.includes("_pf_pair_begin"), "the PIN went over the bridge");
  assert.ok(!dialled.slice(first).some((u) => u.endsWith("/mgmt")));

  const before = dialled.length;
  dial(engine);
  assert.deepEqual(dialled.slice(before), [BRIDGED], "the reconnect skips WebTransport");

  sockets.at(-1)!.onclose!({ code: 1006, reason: "" });
  await flush();
  dial(engine);
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe", "WebTransport first again");
});

test("the bridge is remembered for half a minute, not across a move to another network", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const { engine } = engineIn("needs-pairing", "w/abc", "https://page.example/h/hint-age");
  engine.pair("1234");
  t.mock.timers.tick(3000);
  await flushMocked();
  sockets.at(-1)!.readyState = 1;
  sockets.at(-1)!.onopen!();
  await flush();

  t.mock.timers.tick(29_000);
  const before = dialled.length;
  dial(engine);
  assert.deepEqual(dialled.slice(before), [BRIDGED], "a reconnect soon after skips WebTransport");

  sockets.at(-1)!.readyState = 1;
  sockets.at(-1)!.onopen!();
  await flush();
  t.mock.timers.tick(30_000);
  dial(engine);
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe", "a later one tries WebTransport first");
});

test("the connection dot is the wire's rating, read once a second", () => {
  const { engine, mod } = engineIn("ready");
  Object.assign(mod, {
    _pf_session_phase: () => 2,
    _pf_session_audio_channels: () => 0,
    _pf_hud_panel: () => 0,
  });
  const snapshot = () => ({ width: 0, height: 0, decoded: 60, dropped: 30, uploadMs: 0, backend: null });
  Object.assign(engine, { video: { snapshot } });
  const second = (rating: number) => {
    mod._pf_hud_quality = () => rating;
    Object.assign(engine, { lastSecond: performance.now() - 1000 });
    (engine as unknown as { updateSession(): void }).updateSession();
    return (engine.current as { stats: { quality: string } }).stats.quality;
  };
  assert.equal(second(3), "poor");
  assert.equal(second(0), "starting");
});

test("the statistics say the page's server carries the stream, under a grid alone", () => {
  const { engine, mod } = engineIn("ready");
  Object.assign(engine, { carrierKind: "ws" });
  const notes = (encoded: string) => {
    mod.HEAPU8 = new TextEncoder().encode(encoded);
    Object.assign(mod, { _pf_hud_panel: () => (mod.HEAPU8 as Uint8Array).length, _pf_hud_panel_ptr: () => 0 });
    engine.setStatsTier("normal");
    return (engine as unknown as { hud: { notes: { text: string }[] } | null }).hud?.notes.map((n) => n.text);
  };
  assert.deepEqual(notes("grid\nmode\t1280×720 · 60 Hz\ncolumn\ncolumn\ncolumn\nnote\t2\tFLAC\n"), ["FLAC", english("browser_overlay_carrier_ws")]);
  assert.deepEqual(notes("chip\nfield\t60 fps\n"), []);
  assert.equal(notes(""), undefined, "no panel");
});

test("the statistics hear this device's charge at once, at each change and at each stream", async (t: TestContext) => {
  const charge = Object.assign(new EventTarget(), { level: 0.184, charging: false });
  Object.assign(navigator, { getBattery: async () => charge });
  t.after(() => delete (navigator as { getBattery?: unknown }).getBattery);
  const { engine, mod } = engineIn("ready");
  const told: number[][] = [];
  mod._pf_hud_battery = (...args: number[]) => told.push(args);
  await flush();
  assert.deepEqual(told, [[18, 0]]);
  charge.charging = true;
  charge.dispatchEvent(new Event("chargingchange"));
  assert.deepEqual(told.at(-1), [18, 1]);
  Object.assign(engine, { video: { attach() {} } });
  (engine as unknown as { hello(o: object): void }).hello({ width: 1280, height: 720 });
  assert.equal(told.length, 3, "a session starts without the charge the last one had");

  // No such call, and one the page may not make.
  for (const getBattery of [undefined, () => Promise.reject(new Error("not allowed"))]) {
    Object.assign(navigator, { getBattery });
    const { mod } = engineIn("ready");
    const none: number[][] = [];
    mod._pf_hud_battery = (...args: number[]) => none.push(args);
    await flush();
    assert.deepEqual(none, [[-1, 0]]);
  }
});

test("a codec this browser can't decode gives way to another on offer, once each", () => {
  const { engine, mod } = engineIn("ready");
  const offers: number[] = [];
  mod._pf_session_codecs = (mask: number) => offers.push(mask);
  Object.assign(engine, { codecs: { mask: 0x03, tenBit: false } });
  const undecodable = (codec: number) => (engine as unknown as { undecodable(codec: number): void }).undecodable(codec);
  engine.configure({ codec: "hevc" });
  engine.startStream({ width: 1280, height: 720 });
  const before = dialled.length;
  undecodable(0x02);
  assert.equal(engine.current.kind, "starting", "no error while H.264 is left");
  assert.deepEqual(offers, [0x03, 0x01], "the same stream, offered without HEVC");
  assert.equal(dialled.length, before + 1);

  // The session that took over names its codec once `Welcome` has.
  Object.assign(mod, { _pf_session_phase: () => 2, _pf_session_audio_channels: () => 0, _pf_hud_panel: () => 0 });
  const snapshot = () => ({ codec: 0x01, width: 0, height: 0, decoded: 0, dropped: 0, uploadMs: 0, backend: null });
  Object.assign(engine, { video: { snapshot, close() {} } });
  (engine as unknown as { updateSession(): void }).updateSession();
  const live = engine.current as import("./engine.ts").EngineState;
  assert.equal(
    live.kind === "streaming" && live.stats.launchNotice,
    "This browser can't decode HEVC, so the stream uses H.264 instead of the codec you picked.",
  );

  // H.264 fails too: nothing is left, and HEVC is not offered again.
  undecodable(0x01);
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english("ended_no_codec", { codec: "H.264" }) });
  assert.deepEqual(offers, [0x03, 0x01]);

  // A stream the player starts offers every codec again.
  (engine as unknown as { set(s: unknown): void }).set({ kind: "ready", origin: ORIGIN });
  engine.startStream({ width: 1280, height: 720 });
  assert.equal(offers.at(-1), 0x03);
});

test("a stream no plane can show ends naming its codec", () => {
  const { engine } = engineIn("ready");
  Object.assign(engine, { codecs: { mask: 0x03, tenBit: false } });
  engine.startStream({ width: 1280, height: 720 });
  const snapshot = () => ({ codec: 0x02, width: 0, height: 0, decoded: 0, dropped: 0, uploadMs: 0, backend: null });
  Object.assign(engine, { video: { snapshot, close() {} } });
  (engine as unknown as { undecodable(codec: number): void }).undecodable(0x07);
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english("ended_decode_failed", { codec: "HEVC" }) });
});

/** A stream the player started, live: `Welcome` came and a frame read the phase. */
function streaming() {
  const { engine, mod } = engineIn("ready");
  engine.startStream({ width: 1280, height: 720 });
  Object.assign(mod, { _pf_session_phase: () => 2, _pf_session_audio_channels: () => 0, _pf_hud_panel: () => 0 });
  const snapshot = () => ({ codec: 0x01, width: 0, height: 0, decoded: 0, dropped: 0, uploadMs: 0, backend: null });
  Object.assign(engine, { video: { snapshot, close() {} } });
  (engine as unknown as { updateSession(): void }).updateSession();
  assert.equal(engine.current.kind, "streaming");
  return { engine, mod };
}

const REDIALING = { kind: "starting", origin: ORIGIN, lost: true };

test("a lost link redials the stream after 0, 1, 2, 4 and 8 s, then ends as lost", (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, mod } = streaming();
  for (const wait of [0, 1000, 2000, 4000, 8000]) {
    // The stream's link, then each redial's, dies before it streams.
    close(mod, -1);
    assert.deepEqual(engine.current, REDIALING, `the wait before the ${wait} ms redial`);
    const before = dialled.length;
    if (wait > 0) {
      t.mock.timers.tick(wait - 1);
      assert.equal(dialled.length, before, `nothing dialled before ${wait} ms`);
    }
    t.mock.timers.tick(wait > 0 ? 1 : 0);
    assert.equal(dialled.length, before + 1, `the stream dialled again at ${wait} ms`);
    assert.deepEqual(engine.current, REDIALING);
  }
  close(mod, -1);
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: english("ended_lost"), lost: true });
});

test("a path too small redials, and a redial the host leaves unanswered counts as failed", (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, mod } = streaming();
  close(mod, 0x73);
  assert.deepEqual(engine.current, REDIALING);
  t.mock.timers.tick(0);
  // The host never answers the redial's `Hello`.
  Object.assign(mod, { _pf_session_phase: () => 1, _pf_session_pending: () => 0 });
  Object.assign(engine, { dialBy: performance.now() - 1 });
  const before = dialled.length;
  (engine as unknown as { updateSession(): void }).updateSession();
  assert.deepEqual(engine.current, REDIALING, "not unreachable: the budget has more");
  t.mock.timers.tick(1000);
  assert.equal(dialled.length, before + 1);
});

test("a host's own close, a typed close and the player's leave are never redialed", (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Each with the note the host puts on it for a log, which the player never reads.
  for (const [code, note, id, clean] of [
    [0x52, "game exited", "console_ended_game_exited", true],
    [0, "done", "console_ended_host_ended", true],
    [1, "error", "ended_host_error", false],
  ] as const) {
    const ended = streaming();
    close(ended.mod, code, note);
    const want = { kind: "error", origin: ORIGIN, message: english(id), ...(clean ? { clean } : {}) };
    assert.deepEqual(ended.engine.current, want, note);
  }

  const expired = streaming();
  refuse(expired.mod, 0x69, "");
  close(expired.mod, -1);
  assert.deepEqual(expired.engine.current, { kind: "error", origin: ORIGIN, message: english("reject_access_expired") });

  // Left during the wait: the redial that was due never dials.
  const left = streaming();
  close(left.mod, -1);
  t.mock.timers.tick(0);
  close(left.mod, -1);
  left.engine.leave();
  const before = dialled.length;
  t.mock.timers.tick(10_000);
  assert.equal(dialled.length, before);
  assert.notEqual(left.engine.current.kind, "starting");
});

test("a close after the page's own disconnect says nothing", () => {
  const { engine, mod } = streaming();
  engine.disconnect();
  close(mod, 0);
  assert.deepEqual(engine.current, { kind: "idle" });
});

test("only a 401 at sign-in reads as a forgotten pairing", async () => {
  const fetched = globalThis.fetch;
  const device = { spki: async () => "", sign: async () => new Uint8Array(64) };
  try {
    for (const [status, kind] of [[401, "forgotten"], [429, "error"], [502, "ready"]] as const) {
      globalThis.fetch = (async () => new Response("no", { status })) as typeof fetch;
      const { engine } = engineIn("needs-pairing");
      (engine as unknown as { checkHost(o: string, fp: string, d: unknown): void }).checkHost(ORIGIN, "cd".repeat(32), device);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(engine.current.kind, kind, `status ${status}`);
      if (status === 429) assert.match((engine.current as { message: string }).message, /too many requests/i);
      if (status === 502) {
        const host = (engine.current as { host: { info(): Promise<unknown> } }).host;
        await assert.rejects(host.info(), (e: Error) => /couldn't sign in/.test(e.message) && !/pair/.test(e.message));
      }
    }
  } finally {
    globalThis.fetch = fetched;
  }
});

test("the dial races the host's direct addresses and streams over the first that opens", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => opens.clear());
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/race");
  Object.assign(engine, { direct: ["192.168.1.21", "100.64.1.2", "2001:db8::21"] });
  opens.add("100.64.1.2");
  const before = dialled.length;
  engine.startStream({ width: 1280, height: 720 });
  t.mock.timers.tick(250);
  await flushMocked();
  assert.deepEqual(dialled.slice(before), [
    "https://192.168.1.21:9778/probe",
    "https://100.64.1.2:9778/probe",
    "https://100.64.1.2:9778/pf2",
  ], "two probes a quarter second apart, then the session on the one that opened");
  assert.equal(engine.current.kind, "starting");

  // The next dial tries the host's order again: the page may be on another network by now.
  opened.clear();
  const again = dialled.length;
  dial(engine);
  await flushMocked();
  assert.equal(dialled[again], "https://192.168.1.21:9778/probe");
});

test("with no direct path the host's WebRTC peer punches through, never the bridge first", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/punch");
  const seen = stubRtc(engine, 50);
  const reports = reportsOf(engine);
  const sockets_before = sockets.length;
  engine.startStream({ width: 1280, height: 720 });
  t.mock.timers.tick(3000);
  await flushMocked();
  assert.deepEqual(seen, { adopted: 1, dropped: 0 });
  assert.deepEqual(reports, [
    { kind: "path", probes: [{ host: "192.168.1.21", ms: null, outcome: "late" }], direct_ms: null, direct_by: null, webrtc_ms: 50, carrier: "rtc", why: "no-direct" },
  ]);
  assert.equal(sockets.length, sockets_before, "nothing through the page's server");
});

test("WebRTC beside the race streams only when its pings are clearly faster than direct's", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => (opens.clear(), openAfter.clear(), measured.clear()));
  /** A dial whose direct path opens in `handshake` ms and answers its pings in `ping` (`null`: a
   *  host that echoes none), WebRTC pinging `rtt`. */
  const dialWith = async (name: string, handshake: number, rtt: number, ping: number | null) => {
    const { engine } = engineIn("ready", "w/abc", `https://page.example/h/${name}`);
    Object.assign(engine, { planeHost: "", direct: ["100.64.0.5"], pingPath: async () => ping });
    opens.add("100.64.0.5");
    opened.clear();
    openAfter.set("100.64.0.5", handshake);
    measured.delete("100.64.0.5");
    const seen = stubRtc(engine, rtt);
    const reports = reportsOf(engine);
    const before = dialled.length;
    engine.startStream({ width: 1280, height: 720 });
    t.mock.timers.tick(handshake);
    await flushMocked();
    told.push(...reports);
    return { seen, session: dialled.slice(before).includes("https://100.64.0.5:9778/pf2") };
  };
  const told: Record<string, unknown>[] = [];
  const direct = { seen: { adopted: 0, dropped: 1 }, session: true };
  assert.deepEqual(await dialWith("lan", 4, 1, 2), direct, "2 ms can't lose");
  assert.deepEqual(await dialWith("derp", 400, 40, 200), { seen: { adopted: 1, dropped: 0 }, session: false }, "200 ms against 40");
  assert.deepEqual(await dialWith("close", 200, 90, 100), direct, "100 ms against 90 stays direct");
  assert.deepEqual(await dialWith("older", 400, 5, null), direct, "a host that can't be pinged streams direct");
  const probe = (ms: number) => [{ host: "100.64.0.5", ms, outcome: "open" }];
  assert.deepEqual(told, [
    { kind: "path", probes: probe(4), direct_ms: 2, direct_by: "ping", webrtc_ms: null, carrier: "wt", why: "direct-close" },
    { kind: "path", probes: probe(400), direct_ms: 200, direct_by: "ping", webrtc_ms: 40, carrier: "rtc", why: "webrtc-faster" },
    { kind: "path", probes: probe(200), direct_ms: 100, direct_by: "ping", webrtc_ms: 90, carrier: "wt", why: "direct-faster" },
    { kind: "path", probes: probe(400), direct_ms: 200, direct_by: "handshake", webrtc_ms: null, carrier: "wt", why: "direct-unpinged" },
  ], "each dial reports what it raced, what it measured and what it took");
});

test("the overlay names the path: the address it dials, WebRTC, or the page's server", () => {
  const { engine } = engineIn("ready");
  const e = engine as unknown as { pathLine(): string | null };
  const ride = (carrierKind: string, address: string | null) => {
    Object.assign(engine, { carrierKind, address });
    return e.pathLine();
  };
  assert.equal(ride("wt", "100.64.1.2"), "Path: direct to 100.64.1.2");
  assert.equal(ride("wt", "[2001:db8::21]"), "Path: direct to [2001:db8::21]");
  assert.equal(ride("rtc", null), "Path: WebRTC, peer to peer");
  assert.equal(ride("ws", null), "Carrier: WebSocket via page server");
});

test("a bridge that never opens names the page's server, not UDP", async (t: TestContext) => {
  const message = () => (engine.current as { message: string }).message;
  // No plane address: the bridge is the only carrier.
  let { engine } = engineIn("ready", "w/abc", "https://page.example/h/unopened");
  Object.assign(engine, { planeHost: "" });
  engine.startStream({ width: 1280, height: 720 });
  sockets.at(-1)!.onclose!({ code: 1006, reason: "" });
  await flush();
  assert.equal(engine.current.kind, "error");
  assert.match(message(), /page's server couldn't open a connection/);

  t.after(() => Object.assign(globalThis, { WebSocket: FakeSocket }));
  Object.assign(globalThis, {
    WebSocket: class {
      constructor() {
        throw new SyntaxError("blocked");
      }
    },
  });
  ({ engine } = engineIn("ready", "w/abc", "https://page.example/h/unbuilt"));
  Object.assign(engine, { planeHost: "" });
  engine.startStream({ width: 1280, height: 720 });
  assert.match(message(), /page's server couldn't open a connection/, "not the WebTransport sentence");
});

test("a carrier that fails after a newer dial says nothing to it", async () => {
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/stale");
  Object.assign(engine, { planeHost: "" });
  engine.startStream({ width: 1280, height: 720 });
  const stale = sockets.at(-1)!;
  dial(engine);
  assert.notEqual(sockets.at(-1), stale, "a second bridge");
  stale.onclose?.({ code: 1006, reason: "" });
  await flush();
  assert.equal(engine.current.kind, "starting", "the newer dial goes on");
});

test("a device key an earlier connect asked for says nothing to a newer one", async () => {
  const { engine, mod } = engineIn("ready");
  const fetched = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = ((u: string) => {
    asked.push(String(u));
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  try {
    void engine.connect("https://192.168.1.31:47990");
    (mod.__pfOnDeviceReady as () => void)();
    (mod.__pfOnDeviceFailed as () => void)();
    await flush();
    assert.equal(engine.current.kind, "reaching", "the newer connect's checks come first");
    assert.deepEqual(asked, ["https://192.168.1.31:47990/api/v1/health"]);
  } finally {
    engine.disconnect();
    globalThis.fetch = fetched;
  }
});

test("a paired host without a pass is renewed once before the dial", async (t: TestContext) => {
  const origin = "https://page.example/h/renew";
  const store = new Map([["pf.hosts", JSON.stringify({ [origin]: { fingerprint: "cd".repeat(32) } })]]);
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem() {} } });
  t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  const { engine } = engineIn("ready", "w/abc", origin);
  let renewals = 0;
  Object.assign(engine, { host: { renewPass: async () => void renewals++ } });
  const before = dialled.length;
  engine.startStream({ width: 1280, height: 720 });
  assert.equal(dialled.length, before, "nothing dialled while the pass is asked for");
  await flush();
  assert.equal(renewals, 1);
  assert.equal(dialled.at(-1), "https://192.168.1.21:9778/probe", "then the dial, with or without a pass");
});

const LOCKED = 0x74;

test("an unlock goes to wasm with its dial, wiped from the page's heap and never kept", () => {
  const { engine, mod, calls } = engineIn("ready");
  const heap = new Uint8Array(64);
  const sent: { bytes: number[]; stay: number }[] = [];
  Object.assign(mod, {
    HEAPU8: heap,
    _malloc: () => 8,
    _pf_session_unlock: (p: number, len: number, stay: number) => {
      sent.push({ bytes: [...heap.subarray(p, p + len)], stay });
      return 1;
    },
  });
  engine.startStream({ width: 1280, height: 720, profile: "kid", unlock: { secret: "2468", stay: true } });
  assert.deepEqual(sent, [{ bytes: [0x32, 0x34, 0x36, 0x38], stay: 1 }]);
  assert.ok(heap.every((b) => b === 0), "this page's copy is wiped");
  assert.equal(engine.current.kind, "starting");
  // A restart or a redirect dials from these, so neither may hold the secret.
  const kept = engine as unknown as { streamed: object; pendingStream: object };
  assert.equal("unlock" in kept.streamed, false);
  assert.equal("unlock" in kept.pendingStream, false);
  assert.ok(!calls.includes("_pf_console_unlock"), "the console's prompt is not asked for one");
});

test("a refusal because the account is signed in at the host marks the prompt", () => {
  const { engine, mod } = engineIn("ready");
  const host = {};
  Object.assign(engine, { host });
  engine.startStream({ width: 1280, height: 720, profile: "jane" });
  const said = "jdoe is signed in at the host itself. Try again once they have signed out.";
  for (const id of ["apierr_account_at_desk", "apierr_account_at_desk_locked", "apierr_account_at_desk_idle"]) {
    engine.startStream({ width: 1280, height: 720, profile: "jane" });
    refuse(mod, LOCKED, said, id, { account: "jdoe" });
    const s = engine.current;
    assert.equal(s.kind, "profile-locked", id);
    assert.equal(s.kind === "profile-locked" && s.atDesk, true, id);
  }
  // Any other refusal at the prompt offers nothing more.
  engine.startStream({ width: 1280, height: 720, profile: "jane", unlock: { secret: "pw", stay: false } });
  refuse(mod, LOCKED, "That isn't jdoe's password.", "apierr_credential_wrong");
  const again = engine.current;
  assert.equal(again.kind === "profile-locked" && "atDesk" in again, false);
});

test("an unlock that signs out at the host asks wasm for it with the password", () => {
  const dial = (leaveDesk?: true) => {
    const { engine, mod } = engineIn("ready");
    const order: string[] = [];
    Object.assign(mod, {
      _pf_session_unlock: () => {
        order.push("unlock");
        return 1;
      },
      _pf_session_unlock_leave_desk: () => {
        order.push("leave");
        return 1;
      },
    });
    engine.startStream({ width: 1280, height: 720, profile: "jane", unlock: { secret: "pw", stay: false, ...(leaveDesk ? { leaveDesk } : {}) } });
    assert.equal(engine.current.kind, "starting");
    return order;
  };
  assert.deepEqual(dial(true), ["unlock", "leave"]);
  assert.deepEqual(dial(), ["unlock"], "a plain unlock never asks");
});

test("a seat another device streams marks the error, and a take-over dial asks wasm for it", () => {
  const { engine, mod } = engineIn("ready");
  Object.assign(engine, { host: {} });
  const asked: number[] = [];
  Object.assign(mod, { _pf_session_take_over: (on: number) => asked.push(on) });
  engine.startStream({ width: 1280, height: 720, profile: "kid" });
  refuse(mod, 0x6e, "Someone is already playing as that profile.");
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: "Someone is already playing as that profile.", occupied: true });

  engine.leave();
  engine.startStream({ width: 1280, height: 720, profile: "kid", takeOver: true });
  assert.equal(engine.current.kind, "starting");
  assert.deepEqual(asked, [0, 1], "each dial says, so a take-over never rides a later one");
});

test("no-seat and seat-unavailable mark the error for remote seat recovery", () => {
  const { engine, mod } = engineIn("ready");
  Object.assign(engine, { host: {} });
  engine.startStream({ width: 1280, height: 720, profile: "kid" });
  refuse(mod, 0x6d, "Seat limit reached.");
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: "Seat limit reached.", noSeat: true });

  engine.leave();
  engine.startStream({ width: 1280, height: 720, profile: "kid" });
  refuse(mod, 0x6f, "Seat failed to start.", "close_unlock_not_started");
  assert.deepEqual(engine.current, { kind: "error", origin: ORIGIN, message: "This profile's desktop didn't start. Try again in a moment.", seatUnavailable: true });

  // Relayed-browser or lock-policy refusals must NOT arm seatUnavailable (would destroy a healthy seat).
  for (const id of ["close_unlock_needs_direct", "close_unlock_silent", "close_lock_not_allowed"]) {
    engine.leave();
    engine.startStream({ width: 1280, height: 720, profile: "kid" });
    refuse(mod, 0x6f, "Not allowed.", id);
    const cur: { kind: string } = engine.current;
    assert.equal(cur.kind, "error", id);
    assert.equal("seatUnavailable" in cur, false, id);
  }
});

test("a dial without an unlock takes what the console's prompt typed", () => {
  const { engine, calls } = engineIn("ready");
  engine.startStream({ width: 1280, height: 720, profile: "kid" });
  assert.ok(calls.includes("_pf_console_unlock"));
  assert.ok(!calls.includes("_pf_session_unlock"));
});

test("a profile-locked close asks for the unlock, and the prompt's dial starts from it", () => {
  const { engine, mod } = engineIn("ready");
  const host = {};
  Object.assign(engine, { host });
  engine.startStream({ width: 1280, height: 720, profile: "kid" });
  refuse(mod, LOCKED, "");
  assert.deepEqual(engine.current, { kind: "profile-locked", origin: ORIGIN, host });
  close(mod, LOCKED);
  assert.equal(engine.current.kind, "profile-locked", "the transport's own close changes nothing");

  const before = dialled.length;
  engine.startStream({ width: 1280, height: 720, profile: "kid", unlock: { secret: "0000" } });
  assert.equal(engine.current.kind, "starting");
  assert.equal(dialled.length, before + 1, "dialled again, with no new connect");
  // The host's own sentence for a wrong PIN, as it arrived.
  refuse(mod, LOCKED, "That isn't this profile's PIN.");
  assert.deepEqual(engine.current, { kind: "profile-locked", origin: ORIGIN, host, said: "That isn't this profile's PIN." });
  engine.leave();
  assert.deepEqual(engine.current, { kind: "ready", origin: ORIGIN, host });
});

test("a host that never answers a dial is unreachable; one that says Pending holds it", (t: TestContext) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const dialled = (pending: number) => {
    const { engine, mod } = engineIn("ready");
    Object.assign(engine, { host: {} });
    const closes: (number | undefined)[] = [];
    Object.assign(mod, {
      _pf_session_phase: () => 1,
      _pf_session_pending: () => pending,
      _pf_wt_close: (code?: number) => closes.push(code),
    });
    engine.startStream({ width: 1280, height: 720, profile: "kid", unlock: { secret: "2468" } });
    const tick = () => (engine as unknown as { updateSession(): void }).updateSession();
    const open = () => (mod.__pfOnCtlReady as () => void)();
    return { engine, closes, tick, open };
  };

  const silent = dialled(0);
  // Finding a path has its own limits: the budget runs from the control stream's open.
  now += 60_000;
  silent.tick();
  assert.deepEqual(silent.engine.current, { kind: "starting", origin: ORIGIN }, "a slow path is not a silent host");
  silent.open();
  now += 14_999;
  silent.tick();
  assert.deepEqual(silent.engine.current, { kind: "starting", origin: ORIGIN });
  now += 2;
  silent.tick();
  assert.deepEqual(silent.engine.current, { kind: "unreachable", origin: ORIGIN }, "not a forgotten pairing");
  assert.equal(silent.closes.at(-1), 0x51, "closed with QUIT, as a native connect that gives up");

  // An unlock's `Pending` is the profile's desktop starting, however long that takes.
  const held = dialled(1);
  held.open();
  now += 60_000;
  held.tick();
  assert.deepEqual(held.engine.current, { kind: "starting", origin: ORIGIN, opening: true });
});

test("an approved request whose profile is locked ends paired, not refused", () => {
  const { engine, mod } = engineIn("needs-pairing");
  engine.requestAccess({ width: 1280, height: 720 });
  refuse(mod, LOCKED, "");
  assert.deepEqual(engine.current, { kind: "paired", origin: ORIGIN });
});

test("the prompt's dial has its own budget, however long the typing took", (t: TestContext) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const { engine, mod } = engineIn("ready");
  Object.assign(engine, { host: {} });
  Object.assign(mod, { _pf_session_phase: () => 1, _pf_session_pending: () => 0 });
  const tick = () => (engine as unknown as { updateSession(): void }).updateSession();
  const open = () => (mod.__pfOnCtlReady as () => void)();
  engine.startStream({ width: 1280, height: 720, profile: "kid", unlock: { secret: "1111" } });
  open();
  tick();
  refuse(mod, LOCKED, "That isn't this profile's PIN.");
  // Ten seconds of typing, then ten of waiting: past the refused dial's budget, not this one's.
  now += 10_000;
  engine.startStream({ width: 1280, height: 720, profile: "kid", unlock: { secret: "2468" } });
  open();
  now += 10_000;
  tick();
  assert.equal(engine.current.kind, "starting");
});

test("control and pairing challenges are signed once without waiting for an animation frame", async () => {
  const { engine, mod, calls } = engineIn("ready", undefined, "https://page.example/h/hidden-sign");
  let credPhase = 1; // CRED.READY
  let sessionPhase = 1; // SESSION.OFFERED
  mod._pf_cred_phase = () => credPhase;
  mod._pf_session_phase = () => sessionPhase;
  mod._pf_session_pending = () => 0;
  mod._pf_ctl_recv = () => {
    credPhase = 2; // CRED.NEEDS_SIGNATURE
  };
  const e = engine as unknown as {
    feed: import("./carrier/feed.ts").Feed;
  };
  // AuthChallenge arriving on control stream while tab is hidden (no rAF tick).
  e.feed.control(new Uint8Array([1, 2, 3]));
  await flush();
  assert.equal(calls.filter((c) => c === "_pf_device_sign").length, 1, "control challenge signed immediately");

  // Extra control chunks while signing is still in flight do not re-trigger signing.
  e.feed.control(new Uint8Array([4, 5, 6]));
  await flush();
  assert.equal(calls.filter((c) => c === "_pf_device_sign").length, 1, "in-flight sign is not flooded");

  // Re-dialing via startStream while a stale NEEDS_SIGNATURE is stuck re-binds the key.
  calls.length = 0;
  engine.startStream({ width: 1280, height: 720 });
  assert.ok(calls.includes("_pf_device_init"), "startStream re-binds key to clear stale NEEDS_SIGNATURE");

  // Session failure arriving on control advances state without rAF.
  credPhase = 1;
  mod._pf_ctl_recv = () => {
    sessionPhase = 3; // SESSION.FAILED
  };
  e.feed.control(new Uint8Array([9]));
  await flush();
  assert.equal(engine.current.kind, "error", "control frame advances session state without rAF");

  // requestAccess from needs-pairing also re-binds when a stale NEEDS_SIGNATURE was left behind.
  const knock = engineIn("needs-pairing", undefined, "https://page.example/h/hidden-knock");
  knock.mod._pf_cred_phase = () => 2; // CRED.NEEDS_SIGNATURE
  knock.engine.requestAccess({ width: 1280, height: 720 });
  assert.ok(knock.calls.includes("_pf_device_init"), "requestAccess re-binds key to clear stale NEEDS_SIGNATURE");

  // PairRequest signs immediately without rAF, and PairResult settles to paired without rAF.
  const pairing = engineIn("needs-pairing", undefined, "https://page.example/h/hidden-pair");
  let pairPhase = 1;
  pairing.mod._pf_cred_phase = () => pairPhase;
  pairing.mod._pf_session_phase = () => 0;
  pairing.mod._pf_pair_begin = () => {
    pairPhase = 2; // CRED.NEEDS_SIGNATURE
    return 1;
  };
  Object.assign(pairing.engine, {
    proven: { hash: PLANE.cert_hash_sha256, pin: { fingerprint: "ab".repeat(32) } },
  });
  (pairing.engine as unknown as { sendPairRequest(pin: string): void }).sendPairRequest("1234");
  assert.ok(pairing.calls.includes("_pf_device_sign"), "pairing request signed immediately");
  pairing.mod._pf_ctl_recv = () => {
    pairPhase = 4; // CRED.PAIRED
  };
  (pairing.engine as unknown as { feed: import("./carrier/feed.ts").Feed }).feed.control(new Uint8Array([7]));
  await flush();
  assert.equal(pairing.engine.current.kind, "paired", "pairing settles on control frame without rAF");
});

test("a late refusal on the control stream settles before dial-budget expiry", async (t: TestContext) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const { engine, mod } = engineIn("needs-pairing", undefined, "https://page.example/h/late-refusal");
  mod._pf_cred_phase = () => 1;
  mod._pf_session_phase = () => 1;
  mod._pf_session_pending = () => 0;
  engine.requestAccess({ width: 1280, height: 720 });
  // Past DIAL_BUDGET_MS while tab was hidden, then Refused arrives on control stream.
  now += 20_000;
  mod._pf_ctl_recv = () => {
    queueMicrotask(() => refuse(mod, DENIED, "Denied."));
  };
  (engine as unknown as { feed: import("./carrier/feed.ts").Feed }).feed.control(new Uint8Array([1]));
  await flush();
  assert.equal(engine.current.kind, "pair-refused");
});

/** An engine streaming over WebTransport, its next move's connection stubbed: it opens its
 *  control stream and hears the host's ack at once. */
/** What `engine` reports of its path choices and moves, without the times a test can't pin. */
function reportsOf(engine: object): Record<string, unknown>[] {
  const got: Record<string, unknown>[] = [];
  const opts = (engine as unknown as { opts: object }).opts;
  Object.assign(engine, {
    opts: {
      ...opts,
      onReport: (r: Record<string, unknown>) => {
        const { ms: _ms, secs: _secs, ...rest } = r;
        got.push(rest);
      },
    },
  });
  return got;
}

function streamingOver(name: string) {
  const { engine, mod, calls } = engineIn("ready", undefined, `https://page.example/h/${name}`);
  const e = engine as unknown as { set(s: unknown): void; feed: import("./carrier/feed.ts").Feed };
  const old = { closed: 0, close() {} };
  const made: string[] = [];
  const { Retirable } = moveModule;
  Object.assign(engine, {
    direct: ["100.64.7.7"],
    carrierKind: "wt",
    carrierPlane: { port: 9778, hash: "00".repeat(32) },
    carrierFeed: new Retirable(e.feed),
    address: "192.168.1.21",
    openMove: (to: { kind: string; host?: string }, _port: number, _hash: string, feed: import("./carrier/feed.ts").Feed) => {
      made.push(to.kind === "wt" ? to.host! : to.kind);
      return {
        open: async () => {
          feed.controlReady();
          feed.control(new Uint8Array([1]));
        },
        close() {},
      };
    },
  });
  mod.__pfCarrier = old;
  e.set({ kind: "streaming", origin: `https://page.example/h/${name}`, stats: {} });
  return { engine, mod, calls, made, old };
}
const moveModule = await import("./carrier/move.ts");

test("a stream whose connection is lost moves to a new one and streams on", async (t) => {
  opens.add("100.64.7.7");
  t.after(() => opens.clear());
  const { engine, mod, calls, made, old } = streamingOver("lost");
  const reports = reportsOf(engine);
  close(mod, -1);
  assert.equal(await (engine as unknown as { moving: Promise<boolean> }).moving, true);
  assert.deepEqual(made, ["100.64.7.7"], "the move dials the path that won the race");
  assert.notEqual(mod.__pfCarrier, old, "the session sends on the new connection");
  assert.ok(calls.includes("_pf_handover_begin"));
  assert.equal(engine.current.kind, "streaming", "no dialog");
  assert.equal((engine as unknown as { address: string }).address, "100.64.7.7");
  const probes = (r: Record<string, unknown>) => (r.probes as { host: string; outcome: string }[]).map((p) => `${p.host} ${p.outcome}`);
  assert.deepEqual(
    reports.map((r) => ({ ...r, probes: probes(r) })),
    [
      {
        kind: "move",
        why: "lost",
        from_carrier: "wt",
        from: "192.168.1.21",
        to_carrier: "wt",
        to: "100.64.7.7",
        probes: ["100.64.7.7 open", "192.168.1.21 late"],
        outcome: "moved",
      },
    ],
  );
});

/** Ticks `ms` of mocked time in half seconds, letting promises run between them. */
async function ticked(t: TestContext, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    t.mock.timers.tick(Math.min(500, left));
    await flushMocked();
  }
}

test("a lost stream with no path to move to ends as lost, once the host's grace is spent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { engine, mod } = streamingOver("nowhere");
  const reports = reportsOf(engine);
  close(mod, -1);
  assert.equal(engine.current.kind, "streaming", "a move is tried first");
  await ticked(t, 3000);
  assert.equal(engine.current.kind, "streaming", "one race's miss is no end");
  await ticked(t, LOST_MS);
  assert.deepEqual(reports.map((r) => [r.why, r.to, r.outcome]), [["lost", null, "no-path"]]);
  assert.deepEqual(engine.current, { kind: "error", origin: "https://page.example/h/nowhere", message: english("ended_lost"), lost: true });
});

test("a lost stream's new connection that opens late is not cut off by the host's grace", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  opens.add("100.64.7.33");
  t.after(() => opens.clear());
  const { engine, mod, made } = streamingOver("slow-open");
  Object.assign(engine, { direct: ["100.64.7.33"], address: "192.168.1.33", pingPath: async () => 40 });
  const opening = (engine as unknown as { openMove: (...a: unknown[]) => { open(): Promise<void> } }).openMove;
  Object.assign(engine, {
    openMove: (...a: unknown[]) => {
      const c = opening(...a);
      return { ...c, open: () => new Promise<void>((r) => setTimeout(() => void c.open().then(r), LOST_MS)) };
    },
  });
  const reports = reportsOf(engine);
  close(mod, -1);
  await ticked(t, LOST_MS + 2000);
  assert.deepEqual(made, ["100.64.7.33"]);
  assert.equal(engine.current.kind, "streaming");
  assert.deepEqual(reports.map((r) => [r.why, r.to, r.outcome]), [["lost", "100.64.7.33", "moved"]]);
});

test("a lost stream races again until a path answers, as a phone's new network comes up", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => opens.clear());
  const { engine, mod, made } = streamingOver("late-path");
  Object.assign(engine, { direct: ["100.64.7.31"], address: "192.168.1.31", pingPath: async () => 40 });
  const reports = reportsOf(engine);
  close(mod, -1);
  await ticked(t, 3500);
  assert.deepEqual(made, [], "nothing answered the first race");
  opens.add("100.64.7.31");
  await ticked(t, 3500);
  assert.equal(await (engine as unknown as { moving: Promise<boolean> | null }).moving, null);
  assert.deepEqual(made, ["100.64.7.31"]);
  assert.equal(engine.current.kind, "streaming");
  assert.deepEqual(reports.map((r) => [r.why, r.to_carrier, r.to, r.outcome]), [["lost", "wt", "100.64.7.31", "moved"]]);
});

test("a lost stream with no direct path moves onto the host's WebRTC peer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { engine, mod, made } = streamingOver("lost-to-rtc");
  Object.assign(engine, {
    direct: ["100.64.7.32"],
    address: "192.168.1.32",
    plane: { port: 9778, cert_hash_sha256: "00".repeat(32), rtc: { cert_hash_sha256: "11".repeat(32), ice_servers: [] } },
  });
  const reports = reportsOf(engine);
  close(mod, -1);
  await ticked(t, 4000);
  assert.deepEqual(made, ["rtc"]);
  assert.equal(engine.current.kind, "streaming");
  assert.equal((engine as unknown as { carrierKind: string }).carrierKind, "rtc");
  assert.deepEqual(reports.map((r) => [r.why, r.to_carrier, r.outcome]), [["lost", "rtc", "moved"]]);
});

test("a move whose new connection never opens is given up, and the next move can run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { engine, mod } = streamingOver("hung-open");
  let closed = 0;
  Object.assign(engine, { openMove: () => ({ open: () => new Promise<never>(() => {}), close: () => closed++ }) });
  const reports = reportsOf(engine);
  const e = engine as unknown as { move(why: string, to?: object): Promise<boolean>; moving: Promise<boolean> | null };
  const moved = e.move("better", { kind: "rtc" });
  await ticked(t, MOVE_OPEN_MS);
  assert.equal(await moved, false);
  assert.equal(e.moving, null, "no move holds the next");
  assert.equal(closed, 1, "the unopened connection is closed");
  assert.notEqual(mod.__pfCarrier, undefined, "the stream stays where it was");
  assert.deepEqual(reports.map((r) => [r.why, r.to_carrier, r.outcome]), [["better", "rtc", "not-taken"]]);
});

test("a quiet stream moves once, and again only after datagrams came back or a retry's wait", () => {
  const { engine } = streamingOver("quiet");
  const e = engine as unknown as { watchStall(now: number): void; heardAt: number; movedAt: number };
  let moves = 0;
  Object.assign(engine, { move: () => (moves++, Promise.resolve(true)) });
  e.heardAt = 1000;
  e.watchStall(2500);
  assert.equal(moves, 0, "1.5 s is not quiet yet");
  e.watchStall(3000);
  assert.equal(moves, 1);
  e.movedAt = 3000;
  e.watchStall(4000);
  assert.equal(moves, 1, "nothing heard since the move");
  e.watchStall(8000);
  assert.equal(moves, 2, "a failed move tries again after its wait");
  e.movedAt = 8000;
  e.heardAt = 9000;
  e.watchStall(11_000);
  assert.equal(moves, 3, "quiet again after datagrams came back");
});

test("a stream reports what became of its video five seconds in, and again at its end", () => {
  const { engine, mod } = streamingOver("video");
  const reports = reportsOf(engine);
  const snap = {
    codec: 2, notReady: 3, waitingKey: 40, keys: 1, submitted: 9, decoded: 9, dropped: 0, errors: 1, error: "EncodingError",
    held: 2, presented: 7, firstPresentedAt: 1800, accel: "prefer-hardware", uploadMs: 0, width: 886, height: 1972, backend: "webgl2",
  };
  Object.assign(engine, { video: { snapshot: () => snap, close() {} }, videoSince: 1000 });
  Object.assign(mod, { _pf_session_frames: () => 50 });
  const e = engine as unknown as { watchVideo(now: number): void; stopSession(): void };
  e.watchVideo(5999);
  assert.equal(reports.length, 0, "not before five seconds");
  e.watchVideo(6000);
  e.watchVideo(7000);
  e.stopSession();
  e.stopSession();
  const video = {
    kind: "video", carrier: "wt", codec: "hevc", width: 886, height: 1972, backend: "webgl2", accel: "prefer-hardware",
    received: 50, not_ready: 3, waiting_key: 40, keys: 1, submitted: 9, decoded: 9, held: 2, dropped: 0, presented: 7,
    errors: 1, error: "EncodingError", first_frame_ms: 800,
  };
  assert.deepEqual(reports, [{ ...video, phase: "start" }, { ...video, phase: "end" }], "once at five seconds, once at the end");
});

test("only the carrier the stream rides shows its RTP video, and another carrier takes it down", () => {
  const { engine, mod } = engineIn("ready");
  const shown: string[] = [];
  let removed = 0;
  Object.assign(engine, {
    opts: { ...(engine as unknown as { opts: object }).opts, rtcVideo: true },
    plane: { port: 9778, cert_hash_sha256: "00".repeat(32), rtc: { cert_hash_sha256: "11".repeat(32), ice_servers: [] } },
    showRtpVideo: (t: { id: string }) => {
      shown.push(t.id);
      Object.assign(engine, { rtpVideo: { remove: () => removed++ } });
    },
  });
  const e = engine as unknown as {
    rtcCarrier(o: string, p: number, h: string, f: unknown, d: boolean): { plan: { onVideo(t: unknown): void }; videoTrack: unknown };
    showTracks(c: unknown): void;
    openCarrier(kind: string, port: number, hash: string, address?: string): void;
    feed: unknown;
  };
  const probe = e.rtcCarrier(ORIGIN, 9778, "00".repeat(32), e.feed, true);
  // What the carrier's `ontrack` does with the answer's track.
  probe.videoTrack = { id: "probe" };
  probe.plan.onVideo({ id: "probe" });
  assert.deepEqual(shown, [], "a WebRTC path beside the race shows nothing while it is not chosen");
  mod.__pfCarrier = probe;
  e.showTracks(probe);
  assert.deepEqual(shown, ["probe"], "chosen, its track is shown");
  e.openCarrier("wt", 9778, "00".repeat(32), "192.168.1.21");
  assert.equal(removed, 1, "a direct carrier takes the old track's video down");
});

test("a stream on an RTP track moves to a direct path, and the page's bitrate control takes over again", async () => {
  const { engine, mod, calls, made } = streamingOver("off-rtp");
  let removed = 0;
  Object.assign(engine, { carrierKind: "rtc", address: null, rtpVideo: { remove: () => removed++ } });
  const e = engine as unknown as { move(why: string, to?: unknown): Promise<boolean>; carrierKind: string; address: string | null };
  assert.equal(await e.move("better", { kind: "wt", host: "100.64.7.7" }), true);
  assert.deepEqual(made, ["100.64.7.7"]);
  assert.equal(e.carrierKind, "wt");
  assert.equal(e.address, "100.64.7.7");
  assert.equal(removed, 1, "the track's video comes down");
  assert.ok(calls.includes("_pf_session_external_video"), "the module decodes and paces the video again");
  assert.notEqual(mod.__pfCarrier, undefined);
});

test("a direct stream moves onto WebRTC as the watch's target", async () => {
  const { engine, made } = streamingOver("onto-rtc");
  const e = engine as unknown as { move(why: string, to?: unknown): Promise<boolean>; carrierKind: string; address: string | null };
  assert.equal(await e.move("better", { kind: "rtc" }), true);
  assert.deepEqual(made, ["rtc"], "no race: the watch already measured it");
  assert.equal(e.carrierKind, "rtc");
  assert.equal(e.address, null);
});

test("a watch moves a stream only to a path its pings found clearly faster", async () => {
  const run = async (name: string, kind: "wt" | "rtc", m: unknown) => {
    const { engine } = streamingOver(name);
    const reports = reportsOf(engine);
    const moves: unknown[] = [];
    Object.assign(engine, {
      carrierKind: kind,
      address: kind === "wt" ? "192.168.1.21" : null,
      measurePaths: async () => m,
      move: (why: string, to: unknown) => (moves.push([why, to]), Promise.resolve(true)),
    });
    const e = engine as unknown as { watchPath(now: number): void; watchedAt: number; movedAt: number };
    e.watchedAt = 0;
    e.movedAt = 0;
    e.watchPath(1000);
    assert.equal(reports.length, 0, "not before its first interval");
    e.watchPath(20_000);
    await new Promise((r) => setImmediate(r));
    return { moves, watch: reports.find((r) => r.kind === "watch") };
  };
  const derp = await run("derp-to-rtc", "wt", { current: 120, direct: { host: "192.168.1.21", ms: 120 }, webrtc: 30 });
  assert.deepEqual(derp.moves, [["better", { kind: "rtc" }]], "a relayed direct path gives way to a punched one");
  assert.deepEqual(derp.watch, {
    kind: "watch", carrier: "wt", current_ms: 120, loaded_ms: null, direct: "192.168.1.21", direct_ms: 120, webrtc_ms: 30, move_to: "rtc", probes: [],
  });
  const back = await run("rtc-to-direct", "rtc", { current: 40, direct: { host: "100.64.7.7", ms: 8 }, webrtc: null });
  assert.deepEqual(back.moves, [["better", { kind: "wt", host: "100.64.7.7" }]], "a path that got through its NAT wins back");
  const near = await run("near", "wt", { current: 20, direct: { host: "100.64.7.7", ms: 15 }, webrtc: 12 });
  assert.deepEqual(near.moves, [], "12 ms against 20 is too close to move for");
  const blind = await run("blind", "wt", { current: null, direct: null, webrtc: 5 });
  assert.deepEqual(blind.moves, [], "a path it couldn't ping is never left on a guess");
  const lan = await run("lan", "rtc", { current: 2, direct: { host: "192.168.1.21", ms: 2 }, webrtc: null });
  assert.deepEqual(lan.moves, [["better", { kind: "wt", host: "192.168.1.21" }]], "a LAN's 2 ms wins back from WebRTC's 2");
  const unpinged = await run("lan-unpinged", "rtc", { current: null, direct: { host: "192.168.1.21", ms: 3 }, webrtc: null });
  assert.deepEqual(unpinged.moves, [["better", { kind: "wt", host: "192.168.1.21" }]], "nor waits for WebRTC's own ping");
  const relayed = await run("relayed", "rtc", { current: 20, direct: { host: "100.64.7.7", ms: 12 }, webrtc: null });
  assert.deepEqual(relayed.moves, [], "12 ms is no LAN, and not clearly faster than 20");
  const onDirect = await run("on-direct", "wt", { current: 9, direct: { host: "192.168.1.22", ms: 2 }, webrtc: null });
  assert.deepEqual(onDirect.moves, [], "on a direct path the margins still hold");
});

test("a LAN path left for being slow is not taken back before its hold-off", async () => {
  const { engine } = streamingOver("lan-left");
  const moves: unknown[] = [];
  Object.assign(engine, {
    carrierKind: "rtc",
    address: null,
    measurePaths: async () => ({ current: 3, direct: { host: "192.168.1.21", ms: 2 }, webrtc: null }),
    move: (why: string, to: unknown) => (moves.push([why, to]), Promise.resolve(true)),
  });
  const e = engine as unknown as {
    watchPath(now: number): void;
    watchedAt: number;
    movedAt: number;
    left: Map<string, { ms: number; at: number; forMs: number }>;
  };
  e.watchedAt = 0;
  e.movedAt = 0;
  e.left.set("wt 192.168.1.21", { ms: 300, at: 19_000, forMs: 120_000 });
  e.watchPath(20_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(moves, [], "it was 300 ms under load when the stream left it");
});

test("a stream moved onto WebRTC takes the bridge's RTP track, and the bridge paces it", async () => {
  const { engine, calls } = streamingOver("onto-rtp");
  const { RtcCarrier } = await import("./carrier/rtc.ts");
  const shown: unknown[] = [];
  let audioClosed = 0;
  Object.assign(engine, {
    audio: { close: () => audioClosed++ },
    showRtpVideo: (t: unknown) => shown.push(t),
    playRtpAudio: (t: unknown) => shown.push(t),
    openMove: (_to: unknown, _p: number, _h: string, feed: import("./carrier/feed.ts").Feed) => {
      const c = Object.create(RtcCarrier.prototype) as InstanceType<typeof RtcCarrier>;
      Object.assign(c, {
        rtpVideo: true,
        rtpAudio: true,
        videoTrack: { id: "v" },
        audioTrack: { id: "a" },
        open: async () => {
          feed.controlReady();
          feed.control(new Uint8Array([1]));
        },
        close() {},
      });
      return c;
    },
  });
  Object.assign((engine as unknown as { opts: object }).opts, { rtcVideo: true });
  const e = engine as unknown as { move(why: string, to?: unknown): Promise<boolean>; carrierKind: string };
  assert.equal(await e.move("better", { kind: "rtc" }), true);
  assert.equal(e.carrierKind, "rtc");
  assert.deepEqual(shown, [{ id: "v" }, { id: "a" }], "the tracks go up once the stream rides them");
  assert.equal(audioClosed, 1, "the module's own audio gives way to the track's");
  assert.ok(calls.includes("_pf_session_external_video"), "the page's bitrate control steps aside for the bridge's");
});

test("with no direct path, a WebRTC path slower to come up than the comparison's wait still streams", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine } = engineIn("ready", undefined, "https://page.example/h/slow-punch");
  const seen = stubRtc(engine, 60, true);
  const reports = reportsOf(engine);
  engine.startStream({ width: 1280, height: 720 });
  t.mock.timers.tick(3000);
  await flushMocked();
  assert.deepEqual(seen, { adopted: 1, dropped: 0 }, "not given up for a direct path that isn't there");
  assert.deepEqual(reports.map((r) => [r.carrier, r.why, r.webrtc_ms]), [["rtc", "no-direct", 60]]);
});

test("a watch moves a Tailscale stream relayed at 74 ms to WebRTC's 55", async () => {
  const { engine } = streamingOver("relayed");
  const moves: unknown[] = [];
  Object.assign(engine, {
    measurePaths: async () => ({ current: 74, direct: { host: "192.168.1.21", ms: 74 }, webrtc: 55 }),
    move: (why: string, to: unknown) => (moves.push([why, to]), Promise.resolve(true)),
  });
  const e = engine as unknown as { watchPath(now: number): void; watchedAt: number; movedAt: number };
  e.watchedAt = 0;
  e.movedAt = 0;
  e.watchPath(20_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(moves, [["better", { kind: "rtc" }]], "a quarter and 19 ms faster is worth a move");
});

/** A stream watched at `now`, its clock probes having echoed `loaded` ms over the last seconds. */
async function watched(name: string, kind: "wt" | "rtc", m: unknown, loaded: number | null, now = 20_000) {
  const { engine } = streamingOver(name);
  const reports = reportsOf(engine);
  const moves: unknown[] = [];
  Object.assign(engine, {
    carrierKind: kind,
    address: kind === "wt" ? "192.168.1.21" : null,
    measurePaths: async () => m,
    move: (why: string, to: unknown) => (moves.push([why, to]), Promise.resolve(true)),
  });
  const e = engine as unknown as {
    watchPath(now: number): void;
    onClockEcho(t1: number, at: number): void;
    watchedAt: number;
    movedAt: number;
  };
  e.watchedAt = 0;
  e.movedAt = 0;
  if (loaded !== null) for (let t = now - 5000; t < now; t += 1000) e.onClockEcho(t - loaded, t);
  e.watchPath(now);
  await new Promise((r) => setImmediate(r));
  return { engine, e, moves, watch: reports.find((r) => r.kind === "watch") };
}

test("a stream that buffers behind a relay moves, though its idle pings look fine", async () => {
  const w = await watched("derp-queue", "wt", { current: 74, direct: { host: "192.168.1.21", ms: 74 }, webrtc: 70 }, 300);
  assert.deepEqual(w.moves, [["better", { kind: "rtc" }]], "300 ms under load against WebRTC's 70");
  assert.equal(w.watch?.loaded_ms, 300);
  assert.equal(w.watch?.current_ms, 74, "the idle ping is reported beside it");
  const calm = await watched("derp-calm", "wt", { current: 74, direct: { host: "192.168.1.21", ms: 74 }, webrtc: 70 }, 76);
  assert.deepEqual(calm.moves, [], "no queue, nothing to gain");
});

test("a path left for its queue is not moved back to on an idle ping, for a while", async () => {
  const w = await watched("left", "wt", { current: 74, direct: { host: "192.168.1.21", ms: 74 }, webrtc: 70 }, 300);
  assert.equal(w.moves.length, 1);
  Object.assign(w.engine, {
    carrierKind: "rtc",
    address: null,
    measurePaths: async () => ({ current: 70, direct: { host: "192.168.1.21", ms: 40 }, webrtc: null }),
  });
  w.e.movedAt = 0;
  w.e.watchPath(45_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(w.moves.length, 1, "its idle 40 ms is not what it gave under load");
});

test("a path left for its queue again counts so twice as long", async () => {
  const queued = { current: 74, direct: { host: "192.168.1.21", ms: 74 }, webrtc: 70 };
  const w = await watched("left-twice", "wt", queued, 300);
  assert.equal(w.moves.length, 1);
  const engine = w.engine as unknown as { carrierKind: string; address: string | null };
  // Back on the direct path, and left for its queue once more.
  const second = 200_000;
  Object.assign(w.engine, { carrierKind: "wt", address: "192.168.1.21", measurePaths: async () => queued });
  w.e.watchedAt = 0;
  w.e.movedAt = 0;
  for (let t = second - 5000; t < second; t += 1000) w.e.onClockEcho(t - 300, t);
  w.e.watchPath(second);
  await new Promise((r) => setImmediate(r));
  assert.equal(w.moves.length, 2);
  const idle = async (at: number) => {
    Object.assign(engine, { carrierKind: "rtc", address: null });
    Object.assign(w.engine, { measurePaths: async () => ({ current: 70, direct: { host: "192.168.1.21", ms: 40 }, webrtc: null }) });
    w.e.watchedAt = 0;
    w.e.movedAt = 0;
    w.e.watchPath(at);
    await new Promise((r) => setImmediate(r));
  };
  await idle(second + 125_000);
  assert.equal(w.moves.length, 2, "two minutes are not its while any more");
  await idle(second + 245_000);
  assert.equal(w.moves.length, 3, "four are");
});

test("a sudden queue brings the next watch forward", async () => {
  const w = await watched("burst", "wt", { current: 74, direct: { host: "192.168.1.21", ms: 74 }, webrtc: 200 }, null);
  assert.equal(w.moves.length, 0);
  for (let t = 22_000; t < 27_000; t += 1000) w.e.onClockEcho(t - 400, t);
  Object.assign(w.engine, { measurePaths: async () => ({ current: 74, direct: null, webrtc: 70 }) });
  w.e.watchPath(27_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.moves, [["better", { kind: "rtc" }]], "seven seconds after the last, not twenty");
});

test("a watch that a queue brought forward always times WebRTC", async () => {
  const asked: boolean[] = [];
  const w = await watched("asks-rtc", "wt", { current: 74, direct: null, webrtc: null }, null);
  Object.assign(w.engine, {
    measurePaths: async (_kind: string, webrtc: boolean) => (asked.push(webrtc), { current: 74, direct: null, webrtc: 70 }),
  });
  for (let t = 22_000; t < 27_000; t += 1000) w.e.onClockEcho(t - 400, t);
  w.e.watchPath(27_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [true], "the second watch, not only every third");
  assert.deepEqual(w.moves, [["better", { kind: "rtc" }]]);
});

test("a stream whose RTP track stops drawing frames moves, though other datagrams still come", () => {
  const { engine } = streamingOver("rtp-dark");
  let frames = 0;
  const moves: string[] = [];
  Object.assign(engine, {
    carrierKind: "rtc",
    rtpVideo: { getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }), remove() {} },
    move: (why: string) => (moves.push(why), Promise.resolve(true)),
  });
  const e = engine as unknown as { watchStall(now: number): void; heardAt: number };
  e.watchStall(1000);
  frames = 30;
  e.heardAt = 2900;
  e.watchStall(2900);
  e.watchStall(4500);
  assert.deepEqual(moves, [], "frames came 1.6 s ago");
  e.heardAt = 5000;
  e.watchStall(5000);
  assert.deepEqual(moves, ["stall"], "no frame for 2 s, whatever else the carrier delivers");
});

test("an RTP track that never draws a frame counts as quiet after five seconds", () => {
  const { engine } = streamingOver("rtp-never");
  const moves: string[] = [];
  Object.assign(engine, {
    carrierKind: "rtc",
    rtpVideo: { getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }), remove() {} },
    move: (why: string) => (moves.push(why), Promise.resolve(true)),
  });
  const e = engine as unknown as { watchStall(now: number): void };
  e.watchStall(1000);
  e.watchStall(4000);
  assert.deepEqual(moves, [], "a fresh track waits for its key frame");
  e.watchStall(6000);
  assert.deepEqual(moves, ["stall"]);
});

test("a seat's dial takes the path the door's dial chose, rather than measuring again", () => {
  const follow = (kind: string, address: string | null) => {
    const { engine, mod } = engineIn("ready", undefined, `https://page.example/h/door-${kind}`);
    engine.startStream({ width: 1280, height: 720 });
    const reports = reportsOf(engine);
    const opened: unknown[] = [];
    Object.assign(engine, {
      carrierKind: kind,
      address,
      openCarrier: (k: string, port: number, _h: string, at?: string) => opened.push([k, port, at]),
    });
    const before = dialled.length;
    (mod.__pfOnRedirect as (port: number, certHash: string) => void)(9784, "ab".repeat(32));
    (mod.__pfOnDeviceReady as () => void)();
    return { opened, probes: dialled.slice(before), reports };
  };
  const rtc = follow("rtc", null);
  assert.deepEqual(rtc.opened, [["rtc", 9784, undefined]]);
  assert.deepEqual(rtc.probes, [], "no race of its own");
  assert.deepEqual(rtc.reports.map((r) => [r.carrier, r.why]), [["rtc", "door"]]);
  const wt = follow("wt", "100.64.0.5");
  assert.deepEqual(wt.opened, [["wt", 9784, "100.64.0.5"]], "the address the door's path won with");
});

test("a watch on a slow path times WebRTC every time, not only on its turn", async () => {
  const asked: boolean[] = [];
  const w = await watched("slow-asks", "wt", { current: null, direct: null, webrtc: null }, 118);
  Object.assign(w.engine, {
    measurePaths: async (_kind: string, webrtc: boolean) => (asked.push(webrtc), { current: null, direct: null, webrtc: 60 }),
  });
  w.e.watchedAt = 0;
  w.e.watchPath(45_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [true], "118 ms under load is worth a WebRTC setup");
});

test("a watch's direct race waits out a handshake slowed by the stream's own queue", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => (opens.clear(), openAfter.clear()));
  const { engine } = streamingOver("queued-probe");
  Object.assign(engine, { planeHost: "", direct: [], address: "100.64.7.7", pingPath: async () => 90 });
  opens.add("100.64.7.7");
  opened.clear();
  openAfter.set("100.64.7.7", 4000);
  const e = engine as unknown as { measurePaths(kind: string, webrtc: boolean): Promise<{ current: number | null } | null> };
  const m = e.measurePaths("wt", false);
  t.mock.timers.tick(4000);
  await flushMocked();
  assert.equal((await m)?.current, 90, "4 s, past a dial's 3");
});

test("a dial told to start direct opens no WebRTC beside its race, and a pinned carrier is never watched", async () => {
  const { engine } = engineIn("ready", undefined, "https://page.example/h/start-direct");
  let probed = 0;
  Object.assign(engine, {
    opts: { ...(engine as unknown as { opts: object }).opts, startOn: "wt" },
    probeRtc: () => (probed++, null),
  });
  engine.startStream({ width: 1280, height: 720 });
  assert.equal(probed, 0, "the watch decides later, not the dial");

  const pinned = await watched("pinned", "wt", { current: 120, direct: null, webrtc: 30 }, 300);
  Object.assign(pinned.engine, { opts: { ...(pinned.engine as unknown as { opts: object }).opts, carrier: "wt" } });
  pinned.e.watchedAt = 0;
  pinned.moves.length = 0;
  pinned.e.watchPath(60_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pinned.moves, [], "a pin holds");
});

test("a dial told to start direct waits longer for it, as a relayed path opens slowly", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => (opens.clear(), openAfter.clear()));
  const { engine } = engineIn("ready", "w/abc", "https://page.example/h/start-slow");
  Object.assign(engine, {
    planeHost: "",
    direct: ["100.64.0.33"],
    pingPath: async () => 80,
    opts: { ...(engine as unknown as { opts: object }).opts, startOn: "wt" },
  });
  opens.add("100.64.0.33");
  opened.clear();
  openAfter.set("100.64.0.33", 4500);
  const reports = reportsOf(engine);
  const before = dialled.length;
  engine.startStream({ width: 1280, height: 720 });
  await ticked(t, 5000);
  assert.ok(dialled.slice(before).includes("https://100.64.0.33:9778/pf2"), "4.5 s, past a dial's 3");
  assert.deepEqual(reports.map((r) => [r.carrier, r.why]), [["wt", "direct"]]);
});

test("a dial told to start on WebRTC opens it straight away, unpinned", () => {
  const { engine } = engineIn("ready", undefined, "https://page.example/h/start-rtc");
  const reports = reportsOf(engine);
  const opened: string[] = [];
  Object.assign(engine, {
    opts: { ...(engine as unknown as { opts: object }).opts, startOn: "rtc" },
    plane: { port: 9778, cert_hash_sha256: "00".repeat(32), rtc: { cert_hash_sha256: "11".repeat(32), ice_servers: [] } },
    boundHash: "00".repeat(32),
    openCarrier: (k: string) => opened.push(k),
  });
  const before = dialled.length;
  engine.startStream({ width: 1280, height: 720 });
  assert.deepEqual(opened, ["rtc"]);
  assert.deepEqual(dialled.slice(before), [], "no direct race");
  assert.deepEqual(reports.map((r) => [r.carrier, r.why]), [["rtc", "start"]]);
});

test("a watch whose measuring never ends is given up and said, and the next one runs", async () => {
  const { engine } = streamingOver("hung-watch");
  const reports = reportsOf(engine);
  let calls = 0;
  Object.assign(engine, { measurePaths: () => (calls++, new Promise(() => {})) });
  const e = engine as unknown as { watchPath(now: number): void; watchedAt: number; movedAt: number; watching: boolean };
  e.watchedAt = 0;
  e.movedAt = 0;
  (engine as unknown as { watchTimeoutMs: number }).watchTimeoutMs = 10;
  e.watchPath(20_000);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(e.watching, false, "no longer out");
  assert.deepEqual(reports.map((r) => [r.kind, r.current_ms, r.move_to]), [["watch", null, null]]);
  e.watchPath(40_000);
  assert.equal(calls, 2);
});

test("a watch's WebRTC probe that never opens is given up in its time, and closed", async () => {
  const { timeRtcProbe } = await import("./engine.ts");
  let closed = 0;
  const probe = (open: () => Promise<void>) => ({ open, pingRtt: async () => 31, close: () => void closed++ });
  assert.equal(await timeRtcProbe(probe(() => new Promise(() => {})), 20), null, "an offer that never comes back");
  assert.equal(closed, 1);
  assert.equal(await timeRtcProbe(probe(async () => {}), 20), 31);
  assert.equal(await timeRtcProbe(probe(async () => Promise.reject(new Error("no"))), 20), null);
  assert.equal(closed, 3, "closed every time");
});
