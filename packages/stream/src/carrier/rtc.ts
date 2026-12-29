// The plane through the host's own WebRTC peer: the carrier for a page reached through a tunnel,
// where the host's UDP port is out of reach but a direct path can be punched with STUN. Only the
// offer and answer ride the page's HTTPS; the session goes peer to peer.
//
// The host bridges the peer connection into the plane at `port` over loopback, so this speaks
// the WebSocket bridge's framing (`frame.ts`) on the reliable `ctl` channel and sends datagrams
// bare on the lossy `dg` channel. The answer's DTLS fingerprint must be the hash the host's
// identity attests, so a page server or tunnel that rewrites the signalling is refused.

import type { Carrier, Transfer } from "../emscripten.ts";
import { BiMux } from "./bi.ts";
import type { Feed } from "./feed.ts";
import { decode, encode, type Frame, TAG } from "./frame.ts";

/** How often the bridge is pinged. Its round trip is what `rttUs` reports. */
const PING_MS = 1000;
/** How many pings time a path, and how long each waits for its answer. */
export const PINGS = 5;
export const PING_WAIT_MS = 500;
/** Pings in a row without a pong before the bridge counts as gone. The host's bridge answers
 *  every one, the first included. */
const UNANSWERED = 10;
/** How long ICE may stay disconnected before the path counts as gone. A phone that changed
 *  networks never heals its old path, and the move onto a new one starts sooner. */
export const DISCONNECTED_MS = 3000;
/** How long ICE may gather before the offer goes with what it has. A public IPv4 (`srflx`)
 *  candidate ends the wait early: the host probes its port to punch through its NAT, and an
 *  IPv6 one gives it nothing to probe. */
const GATHER_MS = 8000;
/** How long the channels may take to open once the answer is in, unless the plan says: punching
 *  into a home behind NAT from a mobile network can take tens of seconds. */
const OPEN_MS = 90_000;
/** Bytes waiting on `dg` past which a datagram is dropped, as a full UDP buffer drops it. */
const DATAGRAM_BUFFER = 256 * 1024;
/** The most peer connections one dial knocks with ([`RtcPlan.twins`]), and how many unless the
 *  plan says. Each twin takes one port of the carrier's NAT. */
export const MAX_TWINS = 64;
const TWINS = 32;
/** How long the first peer connection may take to connect before its twins join. A direct LAN
 *  or an easy NAT connects within it, and never sees a twin. */
const TWINS_AFTER_MS = 1000;

/** What the host publishes for its peer, and the plane a session goes to. */
export interface RtcPlan {
  /** `POST` the offer here: the host's `/api/v1/webrtc`, as the page reaches the host's API. */
  signal: string;
  /** The SHA-256 of the host peer's DTLS certificate, lowercase hex, as its identity attests. */
  certHash: string;
  iceServers: string[];
  /** The plane the host bridges this session to, and its certificate hash. */
  port: number;
  planeHash: string;
  /** How long to wait for a path and the channels, in ms. */
  waitMs?: number;
  /** Ask for the video as an RTP track. `onVideo` gets it, if the host's answer sends one. */
  video?: boolean;
  onVideo?: (track: MediaStreamTrack) => void;
  /** The same for the audio, in stereo. */
  audio?: boolean;
  onAudio?: (track: MediaStreamTrack) => void;
  /** Open the path but not the session: [`RtcCarrier.openControl`] starts it, so a page can
   *  time this path against another first. */
  deferControl?: boolean;
  /** Peer connections that knock at once, [`TWINS`] when unsaid, one for none. A NAT that picks
   *  a random port per destination gives each its own mapping toward the host, and the host's
   *  probes need to hit only one: N of them are found about N times sooner. They join only when
   *  the first has not connected within `twinsAfterMs` ([`TWINS_AFTER_MS`]). They share a
   *  certificate and the first one's ICE credentials, so the host sees one browser, and the
   *  first whose channels open is the session: the host's DTLS answers only the pair it chose. */
  twins?: number;
  twinsAfterMs?: number;
}

/** The `a=ice-ufrag` and `a=ice-pwd` of `sdp`, or `null`. */
export function iceCredentials(sdp: string): { ufrag: string; pwd: string } | null {
  const ufrag = /^a=ice-ufrag:([^\r\n]+)/m.exec(sdp)?.[1];
  const pwd = /^a=ice-pwd:([^\r\n]+)/m.exec(sdp)?.[1];
  return ufrag && pwd ? { ufrag, pwd } : null;
}

/** `sdp` with every section's ICE credentials replaced by `creds`. */
export function withIceCredentials(sdp: string, creds: { ufrag: string; pwd: string }): string {
  return sdp.replace(/^a=ice-ufrag:[^\r\n]*/gm, `a=ice-ufrag:${creds.ufrag}`).replace(/^a=ice-pwd:[^\r\n]*/gm, `a=ice-pwd:${creds.pwd}`);
}

/** `answer` for a twin: only its public candidate on the lowest port, the socket the host's
 *  probes sweep first. Each candidate a twin checks takes a port of the carrier's NAT, and a
 *  carrier lets one phone hold only so many; the host's other candidates are the first peer
 *  connection's. An answer without public candidates stays as it is. */
export function twinAnswer(answer: string): string {
  const srflx = (line: string) => {
    const w = line.slice("a=candidate:".length).split(/\s+/);
    return w[6] === "typ" && w[7] === "srflx" && !w[4]!.includes(":") ? Number(w[5]) : null;
  };
  const lines = answer.split(/(?<=\n)/);
  const ports = lines.filter((l) => l.startsWith("a=candidate:")).map(srflx).filter((p): p is number => p !== null);
  if (!ports.length) return answer;
  const lowest = Math.min(...ports);
  return lines.filter((l) => !l.startsWith("a=candidate:") || srflx(l) === lowest).join("");
}

/** One peer connection of a dial, with its channels and the tracks it got. */
interface Twin {
  pc: RTCPeerConnection;
  ctl: RTCDataChannel;
  dg: RTCDataChannel;
  tracks: MediaStreamTrack[];
}

/** Whether `answer` sends video: a video section with a port. A host that can't rejects it with
 *  port 0, and the video comes over `dg` as without the ask. */
export function sendsVideo(answer: string): boolean {
  return /^m=video [1-9]/m.test(answer);
}

/** The plane's codecs (`CODEC_*` bits: H.264 1, HEVC 2, AV1 4) the answer's video section
 *  accepts: what the next `Hello` may offer while the video rides the track. */
export function answeredCodecs(answer: string): number {
  const video = answer.split(/^m=/m).find((m) => m.startsWith("video "));
  if (!video) return 0;
  const bits: Record<string, number> = { h264: 0x01, h265: 0x02, av1: 0x04 };
  let mask = 0;
  for (const m of video.matchAll(/^a=rtpmap:\d+ ([A-Za-z0-9]+)\//gm)) mask |= bits[m[1]!.toLowerCase()] ?? 0;
  return mask;
}

/** The same for audio. */
export function sendsAudio(answer: string): boolean {
  return /^m=audio [1-9]/m.test(answer);
}

/** `sdp` with its Opus asking for stereo. A browser builds its Opus decoder from its own
 *  description, and decodes mono without `stereo=1` there. */
export function stereoOpus(sdp: string): string {
  const pt = /^a=rtpmap:(\d+) opus\/48000\/2/im.exec(sdp)?.[1];
  if (!pt) return sdp;
  return sdp.replace(new RegExp(`^a=fmtp:${pt} (.*?)(\r?)$`, "m"), (line, params: string, cr: string) =>
    /(^|;)stereo=1/.test(params) ? line : `a=fmtp:${pt} ${params};stereo=1;sprop-stereo=1${cr}`,
  );
}

/** What the overlay reads from the RTP tracks' receive stats: running totals, as the browser
 *  keeps them. */
export interface RtpTotals {
  width: number;
  height: number;
  framesReceived: number;
  bytes: number;
  decoded: number;
  dropped: number;
  packetsLost: number;
  decodeSecs: number;
  /** `true` power-efficient, `false` not, `null` unsaid. */
  hardware: boolean | null;
  audioBufferSecs: number;
  audioEmitted: number;
  audioSamples: number;
  audioConcealed: number;
}

/** The totals in `report`: the video and audio `inbound-rtp` entries, zero where one is absent. */
export function rtpTotals(report: RTCStatsReport): RtpTotals {
  const t: RtpTotals = {
    width: 0,
    height: 0,
    framesReceived: 0,
    bytes: 0,
    decoded: 0,
    dropped: 0,
    packetsLost: 0,
    decodeSecs: 0,
    hardware: null,
    audioBufferSecs: 0,
    audioEmitted: 0,
    audioSamples: 0,
    audioConcealed: 0,
  };
  report.forEach((r: Record<string, unknown>) => {
    if (r.type !== "inbound-rtp") return;
    const n = (k: string) => (typeof r[k] === "number" ? (r[k] as number) : 0);
    if (r.kind === "video") {
      t.width = n("frameWidth");
      t.height = n("frameHeight");
      t.framesReceived = n("framesReceived");
      t.bytes = n("bytesReceived");
      t.decoded = n("framesDecoded");
      t.dropped = n("framesDropped");
      t.packetsLost = n("packetsLost");
      t.decodeSecs = n("totalDecodeTime");
      if (typeof r.powerEfficientDecoder === "boolean") t.hardware = r.powerEfficientDecoder;
    } else if (r.kind === "audio") {
      t.audioBufferSecs = n("jitterBufferDelay");
      t.audioEmitted = n("jitterBufferEmittedCount");
      t.audioSamples = n("totalSamplesReceived");
      t.audioConcealed = n("concealedSamples");
    }
  });
  return t;
}

/** One overlay window: what the totals gained since `was`, the last read (`null` before the
 *  first). The decode time and the audio buffer are the window's own means. */
export interface RtpWindow {
  frames: number;
  bytes: number;
  decoded: number;
  dropped: number;
  lost: number;
  decodeUs: number;
  audioMs: number;
}

export function rtpWindow(was: RtpTotals | null, t: RtpTotals): RtpWindow {
  const gain = (k: keyof RtpTotals) => Math.max(0, (t[k] as number) - ((was?.[k] as number | undefined) ?? 0));
  const decoded = gain("decoded");
  const emitted = gain("audioEmitted");
  return {
    frames: gain("framesReceived"),
    bytes: gain("bytes"),
    decoded,
    dropped: gain("dropped"),
    lost: gain("packetsLost"),
    decodeUs: decoded ? Math.round((gain("decodeSecs") * 1e6) / decoded) : 0,
    audioMs: emitted ? Math.round((gain("audioBufferSecs") * 1000) / emitted) : 0,
  };
}

/** The `a=fingerprint:sha-256` of `sdp` as lowercase hex without colons, or `null`. */
export function fingerprintOf(sdp: string): string | null {
  const m = /^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)\s*$/m.exec(sdp);
  return m?.[1] ? m[1].replace(/:/g, "").toLowerCase() : null;
}

export class RtcCarrier implements Carrier {
  private pc: RTCPeerConnection | null = null;
  /** The peer connections the dial in progress knocks with; the winner alone once it connects. */
  private tries: Twin[] | null = null;
  /** Ends the wait for a twin's ICE. */
  private cancel: (() => void) | null = null;
  private ctlChannel: RTCDataChannel | null = null;
  private dg: RTCDataChannel | null = null;
  private live = false;
  private ctl = false;
  private ping: ReturnType<typeof setInterval> | undefined;
  private rtt = 0;
  private bridgeRtt = 0;
  private unanswered = 0;
  /** The pings `pingRtt` waits on, by the time each was sent. */
  private pongs = new Map<number, (atMs: number) => void>();
  /** The tracks the answer sent, kept for whoever shows them once this carrier is chosen. */
  videoTrack: MediaStreamTrack | null = null;
  audioTrack: MediaStreamTrack | null = null;
  /** The answer sends the video, or the audio, as an RTP track, so none comes over `dg`. */
  rtpVideo = false;
  rtpAudio = false;
  /** The codecs the answer's video accepts, `CODEC_*` bits. */
  rtpCodecs = 0;
  private readonly bi: BiMux;

  constructor(
    private readonly feed: Feed,
    private readonly plan: RtcPlan,
    private readonly post: typeof fetch = (input, init) => fetch(input, init),
    private readonly Peer: typeof RTCPeerConnection = RTCPeerConnection,
  ) {
    this.bi = new BiMux(
      (f) => this.send(f),
      (stream) => {
        if (this.live) this.feed.transfer?.(stream);
      },
    );
  }

  open(): Promise<void> {
    const tries: Twin[] = [];
    this.tries = tries;
    return this.connect(tries).catch((e) => {
      // A close while it opened, as of a path the page chose against, is no failure to report.
      const ours = this.tries === tries;
      if (ours) this.stop();
      for (const t of tries) t.pc.close();
      if (ours) console.error("punktfunk: WebRTC did not open", e);
      throw e;
    });
  }

  /** A peer connection with the channels and transceivers every offer of this plan has. */
  private build(certificates?: RTCCertificate[]): Twin {
    const pc = new this.Peer({ iceServers: [{ urls: this.plan.iceServers }], ...(certificates ? { certificates } : {}) });
    const ctl = pc.createDataChannel("ctl");
    const dg = pc.createDataChannel("dg", { ordered: false, maxRetransmits: 0 });
    const twin: Twin = { pc, ctl, dg, tracks: [] };
    if (this.plan.video) pc.addTransceiver("video", { direction: "recvonly" });
    if (this.plan.audio) pc.addTransceiver("audio", { direction: "recvonly" });
    if (this.plan.video || this.plan.audio) {
      pc.ontrack = (e: RTCTrackEvent) => {
        twin.tracks.push(e.track);
        if (this.pc === pc) this.take(e.track, e.receiver);
      };
    }
    for (const c of [ctl, dg]) c.binaryType = "arraybuffer";
    return twin;
  }

  /** Show `track`, now that its peer connection carries the session. */
  private take(track: MediaStreamTrack, receiver?: RTCRtpReceiver): void {
    if (track.kind === "audio") {
      this.audioTrack = track;
      return this.plan.onAudio?.(track);
    }
    if (track.kind !== "video") return;
    this.videoTrack = track;
    // Hold nothing beyond what the path needs; the host's playout delay asks the same.
    const r = (receiver ?? this.pc?.getReceivers().find((x) => x.track === track)) as
      | (RTCRtpReceiver & { jitterBufferTarget?: number | null; playoutDelayHint?: number })
      | undefined;
    if (r && "jitterBufferTarget" in Object.getPrototypeOf(r)) r.jitterBufferTarget = 0;
    else if (r) r.playoutDelayHint = 0;
    this.plan.onVideo?.(track);
  }

  /** `pc`'s offer, set as its local description: with `creds` in place of its own when given. */
  private async offer(pc: RTCPeerConnection, creds?: { ufrag: string; pwd: string }): Promise<string> {
    const made = await pc.createOffer();
    let sdp = made.sdp ?? "";
    if (this.plan.audio) sdp = stereoOpus(sdp);
    if (creds) sdp = withIceCredentials(sdp, creds);
    await pc.setLocalDescription({ type: "offer", sdp });
    return pc.localDescription?.sdp ?? "";
  }

  private async connect(tries: Twin[]): Promise<void> {
    let n = Math.max(1, Math.min(MAX_TWINS, Math.floor(this.plan.twins ?? TWINS)));
    let certificates: RTCCertificate[] | undefined;
    if (n > 1) {
      // Twins need the first one's certificate, so it is made before the first.
      const cert = await this.Peer.generateCertificate?.({ name: "ECDSA", namedCurve: "P-256" } as EcKeyGenParams).catch(() => null);
      if (cert) certificates = [cert];
      else n = 1;
    }
    if (this.tries !== tries) throw new Error("closed while opening");
    const first = this.build(certificates);
    tries.push(first);
    if (n === 1) this.pc = first.pc;
    const made = await this.offer(first.pc);
    await gathered(first.pc);
    const offer = first.pc.localDescription?.sdp ?? made;
    if (!offer) throw new Error("no local description");
    const r = await this.post(this.plan.signal, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sdp: offer, port: this.plan.port, hash: this.plan.planeHash }),
    });
    if (!r.ok) throw new Error(`the host answered the offer with ${r.status}`);
    const { sdp } = (await r.json()) as { sdp: string };
    if (fingerprintOf(sdp) !== this.plan.certHash) {
      throw new Error("the answer's DTLS fingerprint is not the one the host attests");
    }
    await first.pc.setRemoteDescription({ type: "answer", sdp });
    this.rtpVideo = !!this.plan.video && sendsVideo(sdp);
    this.rtpCodecs = this.rtpVideo ? answeredCodecs(sdp) : 0;
    this.rtpAudio = !!this.plan.audio && sendsAudio(sdp);
    const waitMs = this.plan.waitMs ?? OPEN_MS;
    const began = performance.now();
    if (n > 1 && !(await this.connectedWithin(first, this.plan.twinsAfterMs ?? TWINS_AFTER_MS))) {
      await this.addTwins(tries, n - 1, certificates, offer, sdp);
    }
    if (this.tries !== tries) throw new Error("closed while opening");
    const winner = tries.length === 1 ? first : await this.firstOpened(tries, Math.max(0, waitMs - (performance.now() - began)));
    if (this.tries !== tries) throw new Error("closed while opening");
    for (const t of tries) if (t !== winner) t.pc.close();
    tries.splice(0, tries.length, winner);
    if (this.pc !== winner.pc) {
      this.pc = winner.pc;
      for (const track of winner.tracks) this.take(track);
    }
    const { pc, ctl, dg } = winner;
    this.ctlChannel = ctl;
    this.dg = dg;
    await opened([ctl, dg], Math.max(0, waitMs - (performance.now() - began)));
    if (this.pc !== pc) throw new Error("closed while opening");
    this.live = true;
    ctl.onmessage = (e: MessageEvent<ArrayBuffer>) => {
      if (this.pc === pc) this.receive(new Uint8Array(e.data));
    };
    dg.onmessage = (e: MessageEvent<ArrayBuffer>) => {
      if (this.pc === pc && this.live) this.feed.datagram(new Uint8Array(e.data));
    };
    const lost = () => {
      if (this.pc === pc && this.live) this.end(-1, "");
    };
    ctl.onclose = lost;
    let disconnected: ReturnType<typeof setTimeout> | undefined;
    pc.onconnectionstatechange = () => {
      clearTimeout(disconnected);
      if (pc.connectionState === "failed" || pc.connectionState === "closed") lost();
      else if (pc.connectionState === "disconnected") disconnected = setTimeout(lost, DISCONNECTED_MS);
    };
    this.ping = setInterval(() => {
      if (this.unanswered >= UNANSWERED) return this.end(-1, "");
      this.unanswered++;
      this.send({ tag: TAG.PING, sentMs: performance.now() });
    }, PING_MS);
    if (!this.plan.deferControl) this.openControl();
  }

  /** Whether `twin`'s ICE connects, or its channels open, within `ms`. */
  private connectedWithin(twin: Twin, ms: number): Promise<boolean> {
    const { pc, ctl, dg } = twin;
    return new Promise((resolve) => {
      const done = (yes: boolean) => {
        clearTimeout(timer);
        this.cancel = null;
        pc.removeEventListener("iceconnectionstatechange", check);
        for (const c of [ctl, dg]) c.removeEventListener("open", check);
        resolve(yes);
      };
      const check = () => {
        const ice = pc.iceConnectionState;
        if (ice === "connected" || ice === "completed" || (ctl.readyState === "open" && dg.readyState === "open")) done(true);
      };
      const timer = setTimeout(() => done(false), ms);
      this.cancel = () => done(false);
      pc.addEventListener("iceconnectionstatechange", check);
      for (const c of [ctl, dg]) c.addEventListener("open", check);
      check();
    });
  }

  /** `count` twins of the first peer connection join `tries`: its certificate, its ICE
   *  credentials in their offers, and `answer` with only the host's first public port. A twin
   *  the browser kept its own credentials for would knock as a stranger: it goes. */
  private async addTwins(tries: Twin[], count: number, certificates: RTCCertificate[] | undefined, offer: string, answer: string) {
    const creds = iceCredentials(offer);
    if (!creds) return;
    const twinsAnswer = twinAnswer(answer);
    for (let i = 0; i < count && this.tries === tries; i++) {
      const twin = this.build(certificates);
      tries.push(twin);
      const kept = iceCredentials(await this.offer(twin.pc, creds).catch(() => ""));
      if (kept?.ufrag !== creds.ufrag || kept.pwd !== creds.pwd) {
        twin.pc.close();
        tries.splice(tries.indexOf(twin), 1);
        continue;
      }
      await twin.pc.setRemoteDescription({ type: "answer", sdp: twinsAnswer }).catch(() => {
        twin.pc.close();
        tries.splice(tries.indexOf(twin), 1);
      });
    }
    console.info(`punktfunk: WebRTC knocks with ${tries.length - 1} of ${count} twins`);
  }

  /** The first of `tries` whose channels both open, or a rejection after `ms` or on a close. */
  private firstOpened(tries: Twin[], ms: number): Promise<Twin> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.cancel = null;
        for (const t of tries) for (const c of [t.ctl, t.dg]) c.removeEventListener("open", check);
      };
      const check = () => {
        const won = tries.find((t) => t.ctl.readyState === "open" && t.dg.readyState === "open");
        if (!won) return;
        done();
        resolve(won);
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error("the data channels did not open"));
      }, ms);
      this.cancel = () => {
        done();
        reject(new Error("closed while opening"));
      };
      for (const t of tries) for (const c of [t.ctl, t.dg]) c.addEventListener("open", check);
      check();
    });
  }

  /** The path's round trip in ms: the lowest of `n` pings, each sent once the last came back
   *  or waited `waitMs`. `null` when none came back. */
  async pingRtt(n = PINGS, waitMs = PING_WAIT_MS): Promise<number | null> {
    let best: number | null = null;
    for (let i = 0; i < n; i++) {
      const sentMs = performance.now();
      const back = new Promise<number | null>((resolve) => {
        this.pongs.set(sentMs, resolve);
        setTimeout(() => resolve(null), waitMs);
      });
      this.send({ tag: TAG.PING, sentMs });
      const at = await back;
      this.pongs.delete(sentMs);
      if (at !== null) best = Math.min(best ?? Infinity, at - sentMs);
    }
    return best;
  }

  sendDatagram(bytes: Uint8Array): boolean {
    const dg = this.dg;
    if (!this.live || dg?.readyState !== "open") return false;
    if (dg.bufferedAmount < DATAGRAM_BUFFER) dg.send(new Uint8Array(bytes));
    return true;
  }

  // The bridge opens the host's control stream on the first tag 1, so it carries the stream-type
  // byte every punktfunk/2 stream opens with; the control stream's is 0.
  openControl(): void {
    if (!this.live || this.ctl) return;
    this.ctl = true;
    this.send({ tag: TAG.CONTROL, bytes: new Uint8Array([0]) });
    this.feed.controlReady();
  }

  sendControl(bytes: Uint8Array): void {
    if (this.ctl) this.send({ tag: TAG.CONTROL, bytes });
  }

  openTransfer(): Promise<Transfer> {
    if (!this.live) return Promise.reject(new Error("WebRTC not open"));
    return Promise.resolve(this.bi.open());
  }

  // Tag 3 carries the close code to the host: `QUIT_CLOSE_CODE` ends the title, 0 leaves it
  // running. The peer connection closes a moment later, so the message leaves first.
  close(code?: number): void {
    const pc = this.pc;
    const live = this.live;
    const tries = this.tries ?? [];
    if (live) this.send({ tag: TAG.CLOSE, code: code ?? 0, reason: "" });
    this.stop();
    if (pc) setTimeout(() => pc.close(), live ? 250 : 0);
    for (const t of tries) if (t.pc !== pc) t.pc.close();
  }

  /** The peer connection's stats, for the overlay while media rides RTP tracks. */
  stats(): Promise<RTCStatsReport> | null {
    return this.pc?.getStats() ?? null;
  }

  rttUs(): number {
    return this.rtt ? this.rtt + this.bridgeRtt : 0;
  }

  private receive(msg: Uint8Array): void {
    const f = decode(msg);
    if (!f) return this.end(-1, "");
    switch (f.tag) {
      case TAG.CONTROL:
        return this.feed.control(f.bytes);
      case TAG.UNI:
        return this.feed.uni(f.bytes);
      case TAG.BI:
        return this.bi.receive(f.id, f.flags, f.bytes);
      case TAG.CLOSE:
        return this.end(f.code, f.reason);
      case TAG.PING: {
        if (f.bridgeRttUs === undefined) return;
        this.pongs.get(f.sentMs)?.(performance.now());
        this.unanswered = 0;
        const sample = Math.round((performance.now() - f.sentMs) * 1000);
        this.rtt = this.rtt ? Math.round(this.rtt + (sample - this.rtt) / 8) : sample;
        this.bridgeRtt = f.bridgeRttUs;
        return;
      }
      default:
        return this.end(-1, "");
    }
  }

  /** The session is over: say so once, and let the peer connection go. */
  private end(code: number, reason: string): void {
    const pc = this.pc;
    this.stop();
    pc?.close();
    this.feed.closed(code, reason);
  }

  private send(f: Frame): void {
    if (this.ctlChannel?.readyState === "open") this.ctlChannel.send(encode(f));
  }

  private stop(): void {
    clearInterval(this.ping);
    this.bi.closeAll();
    this.cancel?.();
    this.pc = null;
    this.tries = null;
    this.ctlChannel = null;
    this.dg = null;
    this.live = false;
    this.ctl = false;
    this.rtt = 0;
    this.bridgeRtt = 0;
    this.unanswered = 0;
    this.rtpVideo = false;
    this.rtpAudio = false;
  }
}

/** ICE gathering done, a public IPv4 candidate found, or `GATHER_MS` gone: the offer carries
 *  what was found. */
export function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      pc.removeEventListener("icecandidate", candidate);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const candidate = (e: Event) => {
      const c = (e as RTCPeerConnectionIceEvent).candidate;
      if (c?.type === "srflx" && c.address && !c.address.includes(":")) done();
    };
    const timer = setTimeout(done, GATHER_MS);
    pc.addEventListener("icegatheringstatechange", check);
    pc.addEventListener("icecandidate", candidate);
  });
}

/** Every channel open, or a rejection after `ms`. */
function opened(channels: RTCDataChannel[], ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the data channels did not open")), ms);
    const check = () => {
      if (channels.every((c) => c.readyState === "open")) {
        clearTimeout(timer);
        resolve();
      } else if (channels.some((c) => c.readyState === "closed")) {
        clearTimeout(timer);
        reject(new Error("a data channel closed while opening"));
      }
    };
    for (const c of channels) {
      c.addEventListener("open", check);
      c.addEventListener("close", check);
    }
    check();
  });
}
