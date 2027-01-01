// The WebRTC carrier against a peer connection written in a few lines: the offer it posts, the
// answer it refuses, what goes out framed, and what comes in reaches the feed.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Feed } from "./feed.ts";
import { decode, encode, type Frame, TAG } from "./frame.ts";
import { fingerprintOf, gathered, RtcCarrier, type RtcPlan } from "./rtc.ts";

const HOST_HASH = "ab".repeat(32);
const answerWith = (hash: string) =>
  `v=0\r\na=fingerprint:sha-256 ${hash.match(/../g)!.join(":").toUpperCase()}\r\n`;

class FakeChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  binaryType = "blob";
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(
    readonly label: string,
    readonly init?: RTCDataChannelInit,
  ) {
    super();
  }
  send(b: Uint8Array) {
    this.sent.push(b.slice());
  }
  // The other end.
  open() {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }
  deliver(b: Uint8Array) {
    this.onmessage?.({ data: b.slice().buffer });
  }
}

class FakePeer extends EventTarget {
  static last: FakePeer;
  channels: FakeChannel[] = [];
  localDescription: { sdp: string } | null = null;
  remote: { type: string; sdp: string } | null = null;
  iceGatheringState = "complete";
  connectionState = "new";
  closed = false;
  onconnectionstatechange: (() => void) | null = null;
  constructor(readonly config: RTCConfiguration) {
    super();
    FakePeer.last = this;
  }
  createDataChannel(label: string, init?: RTCDataChannelInit) {
    const c = new FakeChannel(label, init);
    this.channels.push(c);
    return c;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0 offer" };
  }
  async setLocalDescription(d: { sdp: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remote = d;
    queueMicrotask(() => this.channels.forEach((c) => c.open()));
  }
  close() {
    this.closed = true;
  }
}

function fakeFeed() {
  const got: string[] = [];
  const feed: Feed = {
    datagram: (b) => got.push(`datagram ${[...b]}`),
    control: (b) => got.push(`control ${[...b]}`),
    uni: (b) => got.push(`uni ${[...b]}`),
    controlReady: () => got.push("ready"),
    closed: (code, reason) => got.push(`closed ${code} ${reason}`),
  };
  return { feed, got };
}

const PLAN: RtcPlan = {
  signal: "https://page.example/h/1/api/v1/webrtc",
  certHash: HOST_HASH,
  iceServers: ["stun:stun.example:3478"],
  port: 9783,
  planeHash: "cd".repeat(32),
};

/** A carrier, its peer, what it posted and what reached the feed, the host answering `answer`. */
function carrier(answer: string) {
  const { feed, got } = fakeFeed();
  const posted: { url: string; body: unknown }[] = [];
  const post = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return { ok: true, status: 200, json: async () => ({ sdp: answer }) };
  }) as unknown as typeof fetch;
  const c = new RtcCarrier(feed, PLAN, post, FakePeer as unknown as typeof RTCPeerConnection);
  return { c, got, posted };
}

const frames = (ch: FakeChannel): Frame[] => ch.sent.map((b) => decode(b)!);

test("the answer's fingerprint is read without colons, in lowercase", () => {
  assert.equal(fingerprintOf(answerWith(HOST_HASH)), HOST_HASH);
  assert.equal(fingerprintOf("v=0\r\n"), null);
});

test("the offer goes to the host with the plane it is for, and its channels open", async () => {
  const { c, got, posted } = carrier(answerWith(HOST_HASH));
  await c.open();
  const peer = FakePeer.last;
  assert.deepEqual(peer.config.iceServers, [{ urls: PLAN.iceServers }]);
  assert.deepEqual(posted, [{ url: PLAN.signal, body: { sdp: "v=0 offer", port: 9783, hash: PLAN.planeHash } }]);
  const [ctl, dg] = peer.channels;
  assert.equal(ctl!.label, "ctl");
  assert.deepEqual([dg!.label, dg!.init], ["dg", { ordered: false, maxRetransmits: 0 }]);
  // The control stream opens with its type byte, and the engine hears it is ready.
  assert.deepEqual(frames(ctl!), [{ tag: TAG.CONTROL, bytes: new Uint8Array([0]) }]);
  assert.deepEqual(got, ["ready"]);
  c.close();
});

test("an answer from any other certificate is refused before anything opens", async () => {
  const { c, got } = carrier(answerWith("ef".repeat(32)));
  await assert.rejects(c.open(), /fingerprint/);
  assert.equal(FakePeer.last.remote, null);
  assert.ok(FakePeer.last.closed);
  assert.deepEqual(got, []);
});

test("what arrives reaches the feed, datagrams go bare, and the host's close is the engine's", async () => {
  const { c, got } = carrier(answerWith(HOST_HASH));
  await c.open();
  const [ctl, dg] = FakePeer.last.channels;
  ctl!.deliver(encode({ tag: TAG.CONTROL, bytes: new Uint8Array([7, 8]) }));
  ctl!.deliver(encode({ tag: TAG.UNI, bytes: new Uint8Array([9]) }));
  dg!.deliver(new Uint8Array([5, 1, 2]));
  assert.ok(c.sendDatagram(new Uint8Array([1, 3])));
  assert.deepEqual(dg!.sent, [new Uint8Array([1, 3])]);
  ctl!.deliver(encode({ tag: TAG.CLOSE, code: 0x6c, reason: "busy" }));
  assert.deepEqual(got, ["ready", "control 7,8", "uni 9", "datagram 5,1,2", "closed 108 busy"]);
  assert.ok(FakePeer.last.closed);
  assert.equal(c.sendDatagram(new Uint8Array([1])), false);
});

test("closing tells the host its code before the peer connection goes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { c } = carrier(answerWith(HOST_HASH));
  await c.open();
  const peer = FakePeer.last;
  const ctl = peer.channels[0]!;
  c.close(0x51);
  assert.deepEqual(frames(ctl).at(-1), { tag: TAG.CLOSE, code: 0x51, reason: "" });
  assert.equal(peer.closed, false);
  t.mock.timers.tick(250);
  assert.ok(peer.closed);
});

test("a bridge that never answers a ping is gone after ten", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { c, got } = carrier(answerWith(HOST_HASH));
  await c.open();
  t.mock.timers.tick(10_000);
  assert.deepEqual(got, ["ready"], "ten pings out");
  t.mock.timers.tick(1_000);
  assert.deepEqual(got, ["ready", "closed -1 "]);
  assert.ok(FakePeer.last.closed);
});

test("a path that stays disconnected is gone in three seconds, one that heals is not", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { c, got } = carrier(answerWith(HOST_HASH));
  await c.open();
  const peer = FakePeer.last;
  const answer = () => peer.channels[0]!.deliver(encode({ tag: TAG.PING, sentMs: 0, bridgeRttUs: 0 }));
  const state = (s: string) => {
    peer.connectionState = s;
    peer.onconnectionstatechange?.();
  };
  state("disconnected");
  t.mock.timers.tick(2_000);
  answer();
  state("connected");
  t.mock.timers.tick(2_000);
  answer();
  assert.deepEqual(got, ["ready"], "healed");
  state("disconnected");
  t.mock.timers.tick(2_999);
  assert.deepEqual(got, ["ready"]);
  t.mock.timers.tick(1);
  assert.deepEqual(got, ["ready", "closed -1 "]);
});

test("gathering waits past a public IPv6 candidate for the IPv4 one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pc = Object.assign(new EventTarget(), { iceGatheringState: "gathering" });
  let done = false;
  void gathered(pc as unknown as RTCPeerConnection).then(() => (done = true));
  const found = (type: string, address: string) => {
    const e = Object.assign(new Event("icecandidate"), { candidate: { type, address } });
    pc.dispatchEvent(e);
  };
  found("host", "192.168.1.20");
  found("srflx", "2001:db8::7");
  await Promise.resolve();
  assert.equal(done, false, "an IPv6 public candidate is no reason to stop");
  found("srflx", "203.0.113.7");
  await Promise.resolve();
  assert.equal(done, true);
});
