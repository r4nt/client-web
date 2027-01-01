// The engine: everything a punktfunk browser client does, minus the drawing.
//
// This is the library's surface. A consumer gives it a canvas and gets back a state it can
// render and a handful of verbs; it never touches the wasm module, the transport, the device
// key or the decoder. The state carries facts — `blocked`, `needs-pairing`, `streaming` — and
// never wording, so two very different interfaces can sit on it: the web shell in `apps/web`
// and the gamepad console are both consumers of exactly this.
//
// The wasm module is loaded on `create()`, not on import. It is eight megabytes, and a page that
// imports this library to show a host picker must not pay for it until someone connects.
//
// The order of the trust steps is the whole point and does not vary: reach the host, check its
// attestation against what pairing stored, load the device key, *then* dial — and dial only to
// pair or to stream. Each step can only fail in one direction, and a browser that has never paired
// simply has nothing to check.

import { chipText, updateNotice } from "./access.ts";
import type { Carrier, PunktfunkModule } from "./emscripten.ts";
import { DeviceRefused, fingerprintOf, Host, type LibraryEntry, VersionSkew } from "./host.ts";
import * as pf from "./pf-connect.ts";
import { type Decodable, decodableCodecs, decodeSupported, hdrDisplay, planeBackend, VideoPipe, webgpuUsable } from "./video.ts";
import { InputPipe, padByte, playRumble } from "./input.ts";
import { type Action, type Device, resolve, Shortcuts } from "./shortcuts.ts";
import { AudioPipe, type AudioSnapshot, opusHead, playableChannels } from "./audio.ts";
import { MicPipe, type MicState } from "./mic.ts";
import { STATS_TIERS, type StatsTier } from "./settings.ts";
import type { ConsoleEvent } from "./console-bridge.ts";
import { HostCursor } from "./cursor.ts";
import type { HostTarget } from "./pf-connect.ts";
import { clockStepUs, type DeviceBattery, deviceBattery, deviceName, tizen } from "./platform.ts";
import { decodeStatsPanel, type StatsPanel } from "./stats-panel.ts";
import { type TunnelFetch, tunnelFetch } from "./tunnel.ts";
import { type Feed, wasmFeed } from "./carrier/feed.ts";
import { ClipboardPipe, clipboardUsable, HOST_CAP_CLIPBOARD } from "./clipboard.ts";
import { WtCarrier } from "./carrier/wt.ts";
import { ASK_MS, Move, Retirable } from "./carrier/move.ts";
import { bridgeUrl, WsCarrier } from "./carrier/ws.ts";
import { RtcCarrier, type RtpTotals, rtpTotals, rtpWindow } from "./carrier/rtc.ts";
import { directHosts, pingWt, type Probe, RACE_MS, raceWebTransport, within, type Won } from "./carrier/race.ts";
import { passFor, serverFetch, TooMany } from "./pass.ts";
import { hostSaid, hostWord, words } from "./words.ts";
import { ended, NEVER_OPENED, sessionEnd } from "./session-close.ts";
import { Redial } from "./session-end.ts";
import {
  charToVk,
  computePadLayout,
  evalPadDpad,
  evalPadStick,
  evalPadTrigger,
  type PadConfig,
  type PadControl,
  type TouchMode,
  type VirtualPadState,
  ZERO_PAD_STATE,
} from "./virtual-pad.ts";

export type { AudioSnapshot, AudioState } from "./audio.ts";
export type { MicState } from "./mic.ts";
export type { HostInfo, HostStatus, LibraryEntry } from "./host.ts";
export { VersionSkew } from "./host.ts";
export { type HostTarget, type KnownHost, type Plane, type Reach, hosts, originOf, reach } from "./pf-connect.ts";

/** `pf_cred_phase` and `pf_session_phase`, named. Kept beside the exports they mirror. */
const CRED = { EMPTY: 0, READY: 1, NEEDS_SIGNATURE: 2, PAIRING: 3, PAIRED: 4, FAILED: 5 } as const;
const SESSION = { IDLE: 0, OFFERED: 1, LIVE: 2, FAILED: 3 } as const;
/** Where the stream plays was refused, by core's close token: an unknown profile, no seat, a
 *  seat taken or not up, a profile that wants its unlock. The host decides these only after it
 *  admitted the device. */
const PLACEMENT_REFUSED = new Set(["profile-unknown", "no-seat", "seat-occupied", "seat-unavailable", "profile-locked"]);
/** The pairing gate's refusals, by core's close token. The host sends the code alone and leaves
 *  the sentence to the client. */
const PAIR_REFUSED = new Set([
  "not-armed",
  "bound-other",
  "rate-limited",
  "identity-required",
  "denied",
  "approval-timeout",
  "superseded",
  "wire-version",
]);
/** WebTransport, a WebSocket through the page server's bridge, or WebRTC to the host's own peer. */
type CarrierKind = "wt" | "ws" | "rtc";
/** When the bridge last opened for each origin: a reconnect or a door's redirect within
 *  [`BRIDGED_MS`] does not wait out a dead WebTransport twice. A later dial tries UDP again, as a
 *  page left open may be on another network by then. */
const bridgedAt = new Map<string, number>();
const BRIDGED_MS = 30_000;
/** A UDP blackhole is silence, not an error. 3 s is well past a QUIC handshake on a path that
 *  carries one. */
const WT_SILENCE_MS = 3000;
/** A stream on WebTransport that hears no datagram for this long moves to a new connection, and
 *  a move that found no way tries again after the second. */
const STALL_MS = 2000;
/** How long an RTP track may draw nothing at all before its stream counts as quiet. */
const RTP_FIRST_MS = 5000;
const RETRY_MOVE_MS = 5000;
/** One path takes over from another only this much faster, as a share and in ms, at a dial
 *  and in a running stream's watch alike. A direct path this close to the host is the LAN: it
 *  can't lose, at a dial or off WebRTC, and its comparison is not waited for. */
const RTC_FASTER = 0.2;
const RTC_FASTER_MS = 10;

/** `probe`'s round trip once it opens and answers its pings within `ms`, `null` when it doesn't.
 *  Closed either way. */
export async function timeRtcProbe(
  probe: Pick<RtcCarrier, "open" | "pingRtt" | "close">,
  ms: number,
): Promise<number | null> {
  try {
    return await within(
      probe.open().then(() => probe.pingRtt()),
      ms,
    );
  } catch {
    // A WebRTC path that doesn't open is no option.
    return null;
  } finally {
    probe.close(0);
  }
}

/** The feed of a WebRTC path a watch opens only to ping: nothing it says reaches the session. */
const NO_FEED: Feed = { datagram() {}, control() {}, uni() {}, controlReady() {}, closed() {} };
/** How long a dial waits for WebRTC's round trip before it goes without. */
const RTC_COMPARE_MS = 6000;

/** A WebRTC path opened beside the direct race: its round trip, and the two ends. */
interface RtcProbe {
  /** The lowest of its pings in ms once its path is up, `null` when it didn't come up in time
   *  to compare with a direct path. */
  rtt: Promise<number | null>;
  /** The same, waiting as long as the path itself takes to come up, or fail: for a dial with no
   *  direct path to compare it with. */
  opened: Promise<number | null>;
  /** Stream over it: the session starts on this path. */
  adopt(): void;
  /** Let it go. */
  drop(): void;
}

/** How long a dial waits for the host's first answer — `Welcome`, a pairing's verdict or
 *  `Pending` — from its control stream's open: a native client's connect budget. Finding a path
 *  runs on each carrier's own limits. */
const DIAL_BUDGET_MS = 15_000;

/** How long a request for access waits. The host gives up at 180 s and says so; this is the
 *  backstop for a host that never answers. */
const KNOCK_BUDGET_MS = 185_000;

/** One read of the plane over its own certificate, and how many a pairing makes. The dial just
 *  reached this plane, so a slower read is one the path drops; three fit inside the ten seconds
 *  the host gives the dial to speak. */
const PLANE_READ_MS = 2_500;
const PLANE_READS = 3;

/** `_pf_hud_quality`'s numbers, in order. */
const QUALITY: readonly SessionStats["quality"][] = ["starting", "good", "fair", "poor"];
const UTF8 = new TextDecoder();

export interface SessionStats {
  width: number;
  height: number;
  /** Frames the decoder produced in the last second. */
  fps: number;
  /** Access units the wasm side delivered, since the session opened. */
  accessUnits: number;
  decoded: number;
  dropped: number;
  /** The connection, rated from the wire's loss, repairs and round trip; presentation skips
   *  never count. `starting` until the first second closes. */
  quality: "starting" | "good" | "fair" | "poor";
  /** Average milliseconds uploading a frame to the video plane. */
  uploadMs: number;
  backend: "webgpu" | "webgl2" | null;
  audio: AudioSnapshot;
  /** Is the pointer locked to the video canvas? Only ever true in `capture` mode. */
  pointerCaptured: boolean;
  /** The stats overlay at this session's tier. `null` at `off` and until the first second closes. */
  hud: StatsPanel | null;
  statsTier: StatsTier;
  /** The host's sentence for a launch that did not give the player their game, for
   *  `LAUNCH_NOTICE_MS` after it arrives. */
  launchNotice?: string;
  /** This device's access when it is limited or ends (`Controller only · ends in 12 min`). */
  access?: string;
  /** A change to that access, or the host's warning before it ends, while it shows. */
  accessNotice?: string;
  /** The microphone going up to the host: off until the player turns it on. */
  mic: MicState;
}

/** Long enough to read a sentence with its cause. */
const LAUNCH_NOTICE_MS = 10_000;

/**
 * Where the engine is. Exactly one at a time; `onState` fires on every change.
 *
 * These are facts about the connection, not screens. A renderer decides what each one looks
 * like and what it says.
 */
export type EngineState =
  | { kind: "idle" }
  /** What was typed is not an address. Nothing was tried; the picker should keep it. */
  | { kind: "bad-address"; input: string; message: string }
  | { kind: "reaching"; origin: string }
  /** Reachable, but its certificate has not been accepted in this browser. `acceptUrl` is the
   *  page a person opens once to do that. */
  | { kind: "blocked"; origin: string; acceptUrl: string }
  | { kind: "unreachable"; origin: string }
  /** Reachable and paired before, but the attestation does not chain to the fingerprint that
   *  pairing stored: this is not the host that was paired with. Before a PIN or a request for
   *  access goes out: the plane's own copy of the host's identity doesn't prove the plane. */
  | { kind: "untrusted"; origin: string; reason: string }
  | { kind: "connecting"; origin: string }
  /** The control stream is open and this browser has no pairing with the host. */
  | { kind: "needs-pairing"; origin: string }
  /** The host holds this browser's request for access until someone approves it in the host's
   *  console, where it shows as `name` beside `code`, this device's code. Approval streams on
   *  this same connection. */
  | { kind: "awaiting-approval"; origin: string; name: string; code?: string }
  | { kind: "pairing"; origin: string }
  /** The ceremony succeeded. The host closes after it, as it does for native clients; the
   *  consumer reconnects to stream. */
  | { kind: "paired"; origin: string }
  /** `reason` is the host's own sentence when it gave one: not armed, rate-limited, a wrong PIN,
   *  or a request for access denied or left unanswered. */
  | { kind: "pair-refused"; origin: string; reason?: string }
  /** Authenticated. `host` reaches the management API; nothing is streaming yet. Emitted once
   *  per connection — the host's name and the library are read through `host`, not carried. */
  | { kind: "ready"; origin: string; host: Host }
  /** `startStream` has been called and the host has not answered yet. `opening`: it took the
   *  unlock this dial carried and holds the dial while the profile's desktop starts. `lost`: the
   *  stream's link was lost and this dials it again on core's redial schedule; the title keeps
   *  running on the host. */
  | { kind: "starting"; origin: string; opening?: boolean; lost?: boolean }
  /** The host wants the profile's unlock before it streams: a PIN or an account password.
   *  `said` is its sentence for an unlock it refused; unset, it only asks. `startStream` with
   *  an `unlock` dials again, and `leave` goes back to `ready`. */
  | { kind: "profile-locked"; origin: string; host: Host; said?: string }
  | { kind: "streaming"; origin: string; stats: SessionStats }
  /** The host stopped accepting this browser's credential — it was unpaired there. */
  | { kind: "forgotten"; origin: string }
  /** Over, with why in `message`. `clean`: the stream ended with nothing wrong, by its game's
   *  exit or the host's own end. `lost`: a stream's connection dropped and no move found a new
   *  one; the host's seat still runs, so a new connection a little later finds it where it was. */
  | { kind: "error"; origin?: string; message: string; skew?: boolean; clean?: boolean; lost?: true };

/**
 * The options that can change between — or during — sessions, as opposed to the canvas and the
 * transport host, which are fixed when the engine is made. `EngineOptions` sets their first
 * values and [`Engine.configure`] changes them afterwards.
 *
 * Split out because a settings screen needs exactly this set and nothing else: everything here
 * is either applied to the live input pipe at once, or picked up by the next session.
 */
export interface TunableOptions {
  videoBackend: "auto" | "webgl2" | "webgpu";
  audio: boolean;
  captureInput: boolean;
  /** `absolute` maps the local cursor onto the remote one; `capture` takes pointer lock and
   *  sends relative motion, which is what a game with mouselook needs. */
  pointer: "absolute" | "capture";
  /** Stick travel below this is rest, 0–1. */
  deadzone: number;
  /** The overlay tier a session starts at; Ctrl+Alt+Shift+S cycles it for that session. */
  statsTier: StatsTier;
  /** The overlay's Advanced vocabulary instead of the figures Moonlight shows. Applies at once. */
  advancedStats: boolean;
  /** The codec to ask the host for first. A hint: the host falls back when it cannot. */
  codec: "auto" | "h264" | "hevc" | "av1";
  /** Offer 10-bit HDR when this browser and display can show it. */
  hdr: boolean;
  /** Scroll the other way from what the wheel says. */
  invertScroll: boolean;
  /** Lock the pointer with the mouse's own counts where the browser has them. Off, the lock
   *  sends the OS pointer's travel. Read when the pointer is next locked. */
  rawMouse: boolean;
  /** The `shortcuts` blob; empty is this client's defaults. A stream keeps the bindings it
   *  started with. */
  shortcuts: string;
  /** How touch pointers on the stream canvas drive the host (`trackpad` or `direct`). */
  touchMode: TouchMode;
}

/** What a shortcut can do on this page, in the quick menu's order: the editor offers these, and
 *  a binding to anything else reaches the host as plain buttons. */
export const SHORTCUT_ACTIONS: readonly Action[] = [
  "ring", "end_stream", "disconnect_linger", "stats", "mic", "fullscreen", "release_input", "mouse_mode",
];

/** The bindings `blob` holds for this page: the browser's, or the Samsung set's. */
export function pageShortcuts(blob: string): Shortcuts {
  return resolve(blob, tizen() ? "tizen" : "web", false, "");
}

const TUNABLE_DEFAULTS: TunableOptions = {
  videoBackend: "auto",
  audio: true,
  captureInput: true,
  pointer: "absolute",
  deadzone: 0.05,
  statsTier: "off",
  advancedStats: false,
  codec: "auto",
  hdr: true,
  invertScroll: false,
  rawMouse: false,
  shortcuts: "",
  touchMode: "trackpad",
};

/** `CODEC_*` bits, as `Hello::preferred_codec` names one. */
const CODEC_BIT: Record<TunableOptions["codec"], number> = { auto: 0, h264: 0x01, hevc: 0x02, av1: 0x04 };
/** A `CODEC_*` bit as the player reads it. */
const CODEC_NAME: Record<number, string> = { 0x01: "H.264", 0x02: "HEVC", 0x04: "AV1" };

/** Why a connect took its path: pinned by the consumer; no race run (`bridge-before`: this page
 *  fell back to the bridge before, `no-webtransport`, `no-address`); the direct path too close
 *  for WebRTC to win, or on a host that answers no pings, so no like measure stands against
 *  WebRTC's; one clearly faster than the other; the only one that opened; none; for a seat's
 *  dial after its door's redirect, the door's (`door`); or WebRTC under `startOn` (`start`). */
export type PathWhy =
  | "pinned"
  | "start"
  | "door"
  | "bridge-before"
  | "no-webtransport"
  | "no-address"
  | "direct-close"
  | "direct-unpinged"
  | "webrtc-faster"
  | "direct-faster"
  | "direct"
  | "no-direct"
  | "no-path";

/** What the engine decided about its path to the host, for whoever runs the page to read: at a
 *  connect, the addresses it raced, the round trips it measured and the carrier it took; at a
 *  move, why it moved, from where, to where, and how it ended. Times are in ms. */
export type PathReport =
  | {
      kind: "path";
      probes: Probe[];
      direct_ms: number | null;
      /** Where `direct_ms` came from: pings, the browser's stats, or half the handshake. */
      direct_by: Won["rttBy"] | null;
      webrtc_ms: number | null;
      carrier: CarrierKind | "none";
      why: PathWhy;
    }
  | {
      kind: "move";
      why: MoveWhy;
      /** The carriers and, for a direct one, the address moved from and to. */
      from_carrier: CarrierKind | null;
      from: string | null;
      to_carrier: CarrierKind | null;
      to: string | null;
      probes: Probe[];
      ms: number;
      outcome: "moved" | "no-path" | "not-taken" | "gone";
    }
  | {
      /** A running stream's paths, pinged alike: what it rides, the best direct path, and
       *  WebRTC's; `null` where one was not measured. */
      kind: "watch";
      carrier: CarrierKind;
      current_ms: number | null;
      /** The stream's own round trip under load: its clock probes' median over the last
       *  seconds. A relay that buffers shows here, not in an idle ping. */
      loaded_ms: number | null;
      direct: string | null;
      direct_ms: number | null;
      webrtc_ms: number | null;
      /** Where the stream moves for it, if anywhere. */
      move_to: CarrierKind | null;
      /** How each direct address the watch dialled answered. */
      probes: Probe[];
    }
  | VideoReport;

/** Why a running stream moves: its connection was lost, it went quiet, or a watch found a path
 *  clearly faster than the one it rides. */
export type MoveWhy = "lost" | "stall" | "better";

/** Where a move goes: a direct address, or WebRTC. */
type MoveTarget = { kind: "wt"; host: string } | { kind: "rtc" };

function pathKey(p: MoveTarget): string {
  return p.kind === "wt" ? `wt ${p.host}` : "rtc";
}

/** What became of a stream's video, five seconds in (`start`) and at its end: where its frames
 *  stopped on their way to the screen. Over an RTP track the browser decodes and draws, and
 *  only `received`, `decoded`, `dropped` and `presented` are counted. */
export interface VideoReport {
  kind: "video";
  phase: "start" | "end";
  /** Since `Hello`. */
  secs: number;
  carrier: CarrierKind | null;
  codec: string;
  width: number;
  height: number;
  backend: "webgpu" | "webgl2" | "rtp" | "none";
  accel: HardwareAcceleration | "browser";
  received: number;
  not_ready: number;
  waiting_key: number;
  keys: number;
  submitted: number;
  decoded: number;
  held: number;
  dropped: number;
  presented: number;
  errors: number;
  error: string | null;
  /** From `Hello` to the first frame drawn; `null` when none was. */
  first_frame_ms: number | null;
}

/** When a stream's first video report goes. */
const VIDEO_REPORT_MS = 5000;

/** How often a running stream pings its paths, and every how many of those watches it also
 *  opens a WebRTC path to ping while it rides a direct one; a watch a queue brought forward
 *  always does. */
const WATCH_MS = 20_000;
const WATCH_RTC_EVERY = 3;
/** A path at least this slow has WebRTC timed on every watch: only a LAN's goes without. */
const WATCH_RTC_ABOVE_MS = 30;
/** How long a watch's direct race waits: its handshakes queue behind the stream's own video. */
const WATCH_RACE_MS = 6000;
/** How long a watch's WebRTC path may take to open and answer its pings: its gathering alone
 *  may take 8 s, and its offer's request has no limit of its own. */
export const WATCH_RTC_MS = 12_000;
/** How long a watch may measure before it is given up, and said as one that measured nothing. */
const WATCH_TIMEOUT_MS = 20_000;
/** How long a dial told to start direct races for it: a relayed path's handshake can take 5 s. */
const START_RACE_MS = 6000;
/** How long a move after a lost connection looks for a path: inside the 10 s the host keeps
 *  the session for a handover. */
export const LOST_MS = 9000;
/** How long a move's new connection may take to open: WebRTC's gathering alone may take 8 s. */
export const MOVE_OPEN_MS = 12_000;
/** The pause between a lost connection's races. */
const RETRY_MS = 500;
/** How long the stream's clock probes are kept, and how few make a loaded round trip. A watch
 *  comes as soon as `WATCH_EARLY_MS` after the last when that round trip has doubled, by at
 *  least `QUEUE_MS`. */
const LOADED_MS = 10_000;
const LOADED_MIN = 3;
const WATCH_EARLY_MS = 5000;
const QUEUE_MS = 50;
/** A path left for being slow counts, for this long, as slow as it was when it was left. Each
 *  time the stream leaves it again the while doubles, up to `LEFT_MAX_MS`: a path judged on its
 *  idle ping once its while is over can win the stream back, and lose it again under load. */
const LEFT_MS = 120_000;
const LEFT_MAX_MS = 32 * 60_000;

export interface EngineOptions {
  /** The lower canvas: decoded video goes here and nowhere else. */
  readonly videoCanvas: HTMLCanvasElement;
  /** The upper canvas, for the gamepad console. Optional: the web shell does not use it. */
  readonly uiCanvas?: HTMLCanvasElement;
  /** Which video plane to prefer. `auto` takes WebGPU where the engine has it. */
  readonly videoBackend?: "auto" | "webgl2" | "webgpu";
  /** The name this device pairs under. Defaults to the browser's engine name. */
  readonly deviceName?: string;
  /**
   * Send the keyboard, pointer, wheel and gamepads to the host while streaming. On by default;
   * off for a page that only watches. Keys go from the whole window, so a consumer with fields
   * of its own keeps them by giving them focus — a field never loses a key to the stream.
   */
  readonly captureInput?: boolean;
  /** Play the host's audio. On by default; off for a page that only watches. */
  readonly audio?: boolean;
  /** How the mouse is sent, and the gamepad deadzone. Both changeable later through
   *  [`Engine.configure`]. */
  readonly pointer?: "absolute" | "capture";
  readonly deadzone?: number;
  readonly statsTier?: StatsTier;
  readonly advancedStats?: boolean;
  /**
   * Where to dial the WebTransport plane, when it is not the management origin's hostname.
   * The one case: a dev server proxying `/api` to a host on the LAN — the API answers on
   * `localhost`, the plane does not. Left unset, the hostname the address was typed with is used.
   */
  readonly transportHost?: string;
  /** Pins the carrier, for a test harness: `wt` never falls back, `ws` dials the page server's
   *  bridge straight away, `rtc` the host's WebRTC peer. Unset, the engine picks, and a player
   *  never has to. */
  readonly carrier?: CarrierKind;
  /** The first dial takes this path without comparing the other: `wt` a direct one that opens,
   *  else WebRTC; `rtc` WebRTC. The running stream's watch decides from there, unlike under
   *  `carrier`: for trying a move by hand. */
  readonly startOn?: "wt" | "rtc";
  /** Hears each [`PathReport`]; the engine also logs it to the console. */
  readonly onReport?: (r: PathReport) => void;
  /** How long a WebRTC dial waits for a path and its channels, in seconds. */
  readonly rtcWaitSecs?: number;
  /** Peer connections a WebRTC dial knocks with at once ([`RtcPlan.twins`]). */
  readonly rtcTwins?: number;
  /** A WebRTC dial asks for the video as an RTP track, shown in a `<video>` over the video
   *  canvas. A host that can't send one answers without it, and the video comes as before. */
  readonly rtcVideo?: boolean;
  /** The same for the audio, played in an `<audio>`. Unset, it follows `rtcVideo`. */
  readonly rtcAudio?: boolean;
  /** This consumer draws `profile-locked` as a prompt and dials again with what was typed.
   *  Without it the host tells a locked profile's player to update instead. */
  readonly promptsUnlock?: boolean;
}

export interface StreamOptions {
  width: number;
  height: number;
  fps?: number;
  /** `0` or unset is Automatic: the host picks the rate the link carries and follows it. */
  bitrateKbps?: number;
  /** What the host should launch. Its `id` goes on the wire; unset streams the desktop. */
  launch?: LibraryEntry;
  /** The id of the profile to play as; unset lets the host pick (`profiles.ts`). */
  profile?: string;
  /** What opens that profile, as the prompt took it (`unlock.ts`): sent once, behind this
   *  dial's `Hello`, and not kept. Unset sends what the console's own prompt typed, if any. */
  unlock?: { secret: string; stay?: boolean };
  /** The player said yes to taking the profile's seat over. It lasts until the stream is live:
   *  a redial of a lost stream never carries it. */
  takeOver?: boolean;
  /** Physical (or DPR-synthesized) picture size in millimetres, width then height. Unset or
   *  `null` leaves the host unscaled. */
  displayMm?: [number, number] | null;
}

export class Engine {
  private state: EngineState = { kind: "idle" };
  private readonly listeners = new Set<(s: EngineState) => void>();
  private readonly menuListeners = new Set<() => void>();
  private readonly keyboardGestureListeners = new Set<(show: boolean) => void>();
  /** Allocated wire pad slot for the on-screen virtual controller, or `null` while detached. */
  private vpadSlot: number | null = null;
  private vpadState: VirtualPadState = { ...ZERO_PAD_STATE };
  private origin: string | null = null;
  /** What `connect` was last given, so the engine's own reconnects reach the host the same way. */
  private target: string | HostTarget | null = null;
  /** Where the plane is dialled for the current connection. */
  private planeHost: string | null = null;
  private plane: pf.Plane | null = null;
  /** Where this stream is dialled when the host sent it elsewhere on the box: a door's seat. */
  private seatPlane: { port: number; certHash: string } | null = null;
  /** Where the host's plane answers directly, as its host info named it: what a dial races. */
  private direct: string[] = [];
  /** Counts dials, so a race that a newer dial overtook opens nothing. */
  private dials = 0;
  /** The direct address the stream rides, `null` on WebRTC or the bridge: the overlay names it. */
  private address: string | null = null;
  /** The certificate hash the device credential is bound to, which is the plane it dials. */
  private boundHash: string | null = null;
  /** What a PIN or an approval pins: the identity the holder of `hash` serves, read before either
   *  goes out. */
  private proven: { hash: string; pin: pf.KnownHost } | null = null;
  /** The management API over the plane, for a target that `fetch` cannot reach. Opened once the
   *  plane is known and checked; closed with the connection. */
  private tunnel: TunnelFetch | null = null;
  private video: VideoPipe | null = null;
  private input: InputPipe | null = null;
  private audio: AudioPipe | null = null;
  private mic: MicPipe | null = null;
  /** The shared clipboard, or `null` when this session shares none. Undefined before it is live. */
  private clipboard: ClipboardPipe | null | undefined;
  private readonly cursor = new HostCursor();
  private host: Host | null = null;
  private pairing = false;
  private settled = false;
  /** When the dial under way gives up on a host that has not answered, on `performance.now()`;
   *  `0` with none. */
  private dialBy = 0;
  /** The redial budget of the stream the player last started. Its restarts keep it. */
  private redial = new Redial();
  /** The redial due once the wait `redial` gave is over. */
  private redialTimer: ReturnType<typeof setTimeout> | undefined;
  private lastFrames = 0;
  /** The RTP tracks' picture and sound, while the carrier sends them that way. */
  private rtpVideo: HTMLVideoElement | null = null;
  private rtpAudio: HTMLAudioElement | null = null;
  /** The last `Hello` offered H.264 alone, for the RTP track. */
  private rtpCodecs = false;
  /** The RTP tracks' receive totals at the last overlay window, and a read in flight. */
  private rtpLast: RtpTotals | null = null;
  private rtpReading = false;
  private lastSecond = 0;
  /** What the input pipe was last told the stream measures; a reconfigure moves it. */
  private inputSize = { width: 0, height: 0 };
  private tunable: TunableOptions = TUNABLE_DEFAULTS;
  private fps = 0;
  /** This session's overlay tier and its last lines; `dropped` as of the last window. */
  private tier: StatsTier = TUNABLE_DEFAULTS.statsTier;
  private hud: StatsPanel | null = null;
  /** What the last `streaming` notification showed, so an unchanged frame notifies no one. */
  private shown = "";
  private lastDropped = 0;
  private battery: DeviceBattery | null = null;
  private quality: SessionStats["quality"] = "starting";
  /** The last launch notice and when it arrived (`performance.now()`). */
  private launchNotice: { text: string; at: number } | null = null;
  /** The session's last access advert, read when its counter moves, with its deadline on
   *  `performance.now()` (`null` permanent); and the last notice one made. */
  private access: { seq: number; grants: number; deadline: number | null } = { seq: 0, grants: 0, deadline: null };
  private accessNotice: { text: string; at: number } | null = null;
  private running = true;
  /** A PIN given while the connection was down, sent when the next control stream opens. */
  private pendingPin: string | null = null;
  /** A stream asked for from `ready`, sent as `Hello` when the dial it started opens. */
  private pendingStream: StreamOptions | null = null;
  /** The last stream asked for, which an SDR restart asks for again. */
  private streamed: StreamOptions | null = null;
  /** The stream is an SDR restart, which the next session says once. */
  private sdrNotice = false;
  /** The dial under way carried an unlock, so a `Pending` is the profile's desktop starting. */
  private unlocking = false;
  /** Codec bits this browser failed to decode since the player started the stream. The offer
   *  leaves them out, so two failing codecs can't alternate. */
  private refused = 0;
  /** The codec the stream fell back from, until the session that replaced it names its own. */
  private fellBackFrom = 0;
  /** A request for access, sent as `Hello` when the next control stream opens. Survives `reset`,
   *  as `pendingPin` does, for the reconnect that clears a stale pairing first. */
  private pendingKnock: StreamOptions | null = null;
  /** When the request for access went out, while it waits; `0` otherwise. */
  private knockSince = 0;
  /** Moved by every `reset`: a `connect` that comes back from an await to a newer one was
   *  cancelled or replaced, and says nothing. */
  private epoch = 0;
  /** The `epoch` the device key was last asked for in. A key that comes out of IndexedDB after a
   *  newer connect began belongs to the older one, and says nothing. */
  private keyEpoch = 0;
  /** The fingerprint the last `connect` was told to expect, for the reconnects this engine makes. */
  private expect: string | undefined;
  /** Later keys this connect pinned as pending; a live session confirms them. */
  private laterKeys: pf.HostKeys | undefined;
  /** True once `_pf_device_sign` has been started for the current `NEEDS_SIGNATURE` phase. */
  private signing = false;
  /** Where every carrier puts what it receives. */
  private readonly feed: Feed;
  /** The WebTransport carrier's feed, retired by a move, and the plane port and hash it dialled. */
  private carrierFeed: Retirable | null = null;
  private carrierPlane: { port: number; hash: string } | null = null;
  /** When the last datagram arrived, and when the last move began; `0` before either. */
  private heardAt = 0;
  private movedAt = 0;
  private moving: Promise<boolean> | null = null;
  /** When the last path watch started, whether one is out, and how many ran this stream. */
  private watchedAt = 0;
  private watching = false;
  /** [`WATCH_TIMEOUT_MS`], which a test shortens. */
  private watchTimeoutMs = WATCH_TIMEOUT_MS;
  private watches = 0;
  /** The current path's round trip at the last watch, the worse of idle and loaded. */
  private watchedMs: number | null = null;
  /** The stream's clock probes: when each echo came, and its round trip. */
  private echoes: { at: number; ms: number }[] = [];
  /** Paths left for a faster one: how slow each was, when, and how long it counts so. */
  private left = new Map<string, { ms: number; at: number; forMs: number }>();
  /** The RTP track's frame count as the stall watch last saw it, and when it last moved. */
  private rtpFrames = -1;
  private rtpFramesAt = 0;
  /** When this stream's `Hello` went, until its video's end is reported; and whether its
   *  five-second report went. */
  private videoSince: number | null = null;
  private videoStartTold = false;
  /** The path a door's dial took, which the seat's dial after its redirect takes too. */
  private doorPath: { kind: "wt" | "rtc"; address: string | null } | null = null;
  /** The connect being decided: its dial, what it has measured so far, and why it ran no race. */
  private choice: {
    dial: number;
    probes: Probe[];
    skipped: PathWhy | null;
    direct_ms: number | null;
    direct_by: Won["rttBy"] | null;
    webrtc_ms: number | null;
  } | null = null;
  /** What the current dial rides, and how it gives way to the bridge while it may. */
  private carrierKind: CarrierKind | null = null;
  private fallback: (() => void) | null = null;
  private silence: ReturnType<typeof setTimeout> | undefined;

  private constructor(
    private readonly mod: PunktfunkModule,
    private readonly opts: EngineOptions,
    /** What this browser decodes, probed once at `create`. */
    private readonly codecs: Decodable = { mask: 1, tenBit: false },
    /** How many channels this page can play: 2, 6 or 8, probed once at `create`. */
    private readonly surround = 2,
    /** Whether WebGPU gives this page an adapter, probed once at `create`: HDR needs one. */
    private readonly gpu = false,
    /** Measured `performance.now()` step in µs, probed once at `create` for `stamp_error_us`. */
    private readonly stampErrorUs = 0,
  ) {
    this.tunable = {
      ...TUNABLE_DEFAULTS,
      videoBackend: opts.videoBackend ?? TUNABLE_DEFAULTS.videoBackend,
      audio: opts.audio ?? TUNABLE_DEFAULTS.audio,
      captureInput: opts.captureInput ?? TUNABLE_DEFAULTS.captureInput,
      pointer: opts.pointer ?? TUNABLE_DEFAULTS.pointer,
      deadzone: opts.deadzone ?? TUNABLE_DEFAULTS.deadzone,
      statsTier: opts.statsTier ?? TUNABLE_DEFAULTS.statsTier,
      advancedStats: opts.advancedStats ?? TUNABLE_DEFAULTS.advancedStats,
    };
    const fed = wasmFeed(mod);
    this.feed = {
      ...fed,
      // Control frames arrive on the transport even while the tab is hidden and
      // `requestAnimationFrame` is paused: sign auth challenges, settle pairing, and advance
      // handshake state in a microtask so `pf_refused` / `pf_redirect` settle first.
      control: (b) => {
        fed.control(b);
        queueMicrotask(() => {
          if (!this.running) return;
          this.pumpSign();
          this.pumpCredential();
          if (this.state.kind !== "streaming") this.updateSession();
        });
      },
      datagram: (d) => {
        this.heardAt = performance.now();
        fed.datagram(d);
      },
    };
    this.feed.transfer = (stream) => {
      if (this.clipboard) void this.clipboard.serve(stream);
      else stream.writable.abort().catch(() => {});
    };
    if (opts.promptsUnlock) mod._pf_session_prompts?.(1);
    if (opts.uiCanvas) mod.__pfUiCanvas = opts.uiCanvas;
    mod.__pfOnDeviceReady = () => this.onDeviceReady();
    mod.__pfOnDeviceFailed = () => this.onDeviceFailed();
    mod.__pfOnCtlReady = () => this.onControlStream();
    mod.__pfOnClosed = (code, reason) => this.onClosed(code, reason);
    mod.__pfOnRefused = (code, said) => this.onClosed(code, hostSaid(said));
    mod.__pfOnRedirect = (port, certHash) => this.onRedirect(port, certHash);
    mod.__pfOnLaunchNotice = (verdict) => {
      this.launchNotice = { text: hostSaid(verdict), at: performance.now() };
    };
    mod.__pfOnRumble = (pad, low, high, lt, rt, ms) => playRumble(navigator.getGamepads(), pad, low, high, lt, rt, ms);
    mod.__pfOnCursorShape = (serial, w, h, hx, hy, rgba) => this.cursor.shape(serial, w, h, hx, hy, rgba);
    mod.__pfOnData = () => this.mod._pf_session_pump();
    void deviceBattery().then((battery) => {
      this.battery = battery;
      for (const change of ["levelchange", "chargingchange"]) battery?.addEventListener(change, () => this.tellBattery());
      this.tellBattery();
    });
    requestAnimationFrame(() => this.frame());
  }

  /**
   * Load the wasm module and bring the engine up. Rejects on an engine that cannot decode
   * video, so a consumer says so instead of connecting and showing black.
   */
  static async create(opts: EngineOptions): Promise<Engine> {
    if (!decodeSupported()) {
      throw new Error(words.browser_cannot_decode());
    }
    // WebTransport and the device key exist only there; plain http on a LAN address is not one.
    if (!isSecureContext) {
      throw new Error(words.browser_needs_https());
    }
    const [mod, codecs, channels, gpu, stepUs] = await Promise.all([
      loadModule(),
      decodableCodecs(),
      playableChannels(),
      webgpuUsable(),
      clockStepUs(),
    ]);
    return new Engine(mod, opts, codecs, channels, gpu, stepUs);
  }

  // --- observation ---------------------------------------------------------------------
  get current(): EngineState {
    return this.state;
  }

  /** Called with the current state now, then on every change. Returns the unsubscribe. */
  onState(listener: (s: EngineState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /** Called when the player asks for the quick menu: Ctrl+Alt+Shift+O, or Back+A on a pad.
   *  The menu is the consumer's to draw. Returns the unsubscribe. */
  onMenu(listener: () => void): () => void {
    this.menuListeners.add(listener);
    return () => this.menuListeners.delete(listener);
  }

  /** Called when a 3-finger vertical swipe in trackpad mode requests showing/hiding the soft
   *  keyboard. Returns the unsubscribe. */
  onKeyboardGesture(listener: (show: boolean) => void): () => void {
    this.keyboardGestureListeners.add(listener);
    return () => this.keyboardGestureListeners.delete(listener);
  }

  private set(state: EngineState): void {
    this.state = state;
    for (const l of this.listeners) l(state);
  }

  // --- verbs ---------------------------------------------------------------------------
  /**
   * Reach a host, check it and load the device key; `ready` or `needs-pairing` follows without a
   * dial. Every failure is a state, not a
   * throw: the consumer renders `blocked`, `unreachable`, `untrusted` or `error`, and each
   * says what a person can do about it.
   */
  async connect(address: string | HostTarget, opts: { expectFingerprint?: string | undefined } = {}): Promise<void> {
    let origin: string;
    if (typeof address === "string") {
      try {
        origin = pf.originOf(address);
      } catch (e) {
        return this.set({ kind: "bad-address", input: address, message: message(e) });
      }
    } else {
      origin = address.api.replace(/\/+$/, "");
    }
    // A PIN or a request for access held for one host's reconnect is never sent to another.
    if (origin !== this.origin) {
      this.pendingPin = null;
      this.pendingKnock = null;
    }
    this.reset();
    const epoch = this.epoch;
    const stale = () => epoch !== this.epoch;
    this.expect = opts.expectFingerprint;
    this.origin = origin;
    this.target = address;
    this.planeHost =
      typeof address === "string"
        ? (this.opts.transportHost ?? new URL(origin).hostname)
        : (address.plane ?? "");
    this.set({ kind: "reaching", origin });

    const tunnel = typeof address === "object" && address.tunnel === true;
    if (tunnel) {
      // A packaged page: the bootstrap is the reach probe and the plane in one answer. There is
      // no certificate to accept, so `blocked` cannot happen; the host's own 404 is the one
      // failure with a sentence of its own.
      const b = await pf.bootstrap(pf.bootstrapUrl(origin, this.planeHost));
      if (stale()) return;
      if (b.reach === "unreachable") return this.set({ kind: "unreachable", origin });
      if (b.reach === "no-plane") {
        return this.set({
          kind: "error",
          origin,
          message: words.browser_plane_off(),
        });
      }
      this.plane = b.plane;
    } else {
      // Tell "certificate not accepted" apart from "nothing there" before saying anything: the
      // two are the same opaque error, and only one of them has a fix a person can follow.
      const { reach: state, said } = await pf.reachWhy(origin);
      if (stale()) return;
      if (state === "unreachable") {
        return said ? this.set({ kind: "error", origin, message: said }) : this.set({ kind: "unreachable", origin });
      }
      if (state === "blocked") {
        return this.set({ kind: "blocked", origin, acceptUrl: pf.acceptUrl(origin) });
      }
      let plane: pf.Plane;
      try {
        plane = await pf.fetchPlane(origin);
      } catch (e) {
        return stale() ? undefined : this.set({ kind: "error", origin, message: message(e) });
      }
      if (stale()) return;
      this.plane = plane;
    }
    // Pairing keeps the identity the attestation names. Without one, every pairing is lost at once.
    if (!this.plane.cert_hash_sig || !this.plane.host_cert_der) {
      return this.set({
        kind: "error",
        origin,
        message: words.browser_legacy_identity(),
      });
    }

    // An address with no pairing of its own may be a host paired at another one: its pin
    // vouches for this plane, so the pairing is kept here too and no PIN is asked.
    if (!pf.hosts.fingerprint(origin)) {
      const paired = await pf.hosts.pairedElsewhere(origin, this.plane);
      if (stale()) return;
      if (paired) pf.hosts.remember(origin, paired);
    }
    // A link's pin: a known host must be the one it names, and an unknown one must prove it is.
    const stored = pf.hosts.fingerprint(origin);
    const expect = opts.expectFingerprint?.toLowerCase();
    if (stored && expect && stored.toLowerCase() !== expect) {
      return this.set({ kind: "untrusted", origin, reason: words.browser_link_other_host() });
    }
    const pin = pf.hosts.pin(origin) ?? (expect ? { fingerprint: expect } : null);
    if (pin) {
      let later: pf.HostKeys | undefined;
      try {
        later = await pf.verify(this.plane, pin);
        // The WebRTC peer's certificate, vouched for by the same keys. One that can't be
        // checked is never dialled: refused when the dial is pinned to it, else left out.
        const rtc = this.plane.rtc;
        if (rtc) {
          // A missing signature reads as no attestation, and is refused.
          const vouched = pf.verify(
            {
              ...this.plane,
              cert_hash_sha256: rtc.cert_hash_sha256,
              cert_hash_sig: rtc.cert_hash_sig ?? "",
              browser_sig: rtc.browser_sig ?? "",
              mldsa_sig: rtc.mldsa_sig ?? "",
            },
            pin,
          );
          if (this.opts.carrier === "rtc") await vouched;
          else if (!(await vouched.then(() => true, () => false))) {
            const { rtc: _unvouched, ...plane } = this.plane;
            this.plane = plane;
          }
        }
      } catch (e) {
        // Refuse before dialling. A host that cannot prove it is the one we paired with may still
        // be reachable — that is exactly the case this exists to catch.
        return stale() ? undefined : this.set({ kind: "untrusted", origin, reason: message(e) });
      }
      if (stale()) return;
      // Later keys a paired host's identity named wait for a live session to be confirmed.
      if (later && stored && !pin.keys) {
        pf.hosts.remember(origin, { next: later });
        this.laterKeys = later;
      }
    }
    const plane = typeof this.target === "object" ? this.target?.plane : undefined;
    pf.hosts.remember(origin, plane ? { plane } : {});
    // Every management call from here rides the plane, pinned to the hash just verified. The
    // tunnel is dialled by the first call, not now: the key may still say this host is unpaired.
    if (tunnel) {
      this.tunnel = tunnelFetch(`https://${this.planeHost}:${this.plane.port}/mgmt`, this.plane.cert_hash_sha256);
    }
    this.set({ kind: "connecting", origin });
    // The key BEFORE the connection: the host may ask for a signature the moment the control
    // stream opens, and a key still coming out of IndexedDB would miss it.
    this.bindKey(this.plane.cert_hash_sha256);
  }

  /**
   * Pair with the PIN the host is showing. Ends in `paired` or `pair-refused`, or `untrusted`
   * when the identity `prove` reads before the PIN goes out doesn't hold.
   *
   * The PIN is held and a fresh connection dialled: from `forgotten` or `pair-refused` the host
   * has already closed the last one, as it does after any ceremony and after refusing a
   * credential, and the stale pairing is forgotten. The request goes once that dial's control
   * stream is open and `prove` has read the host's identity.
   */
  pair(pin: string): void {
    const origin = this.origin;
    if (!origin) return;
    switch (this.state.kind) {
      case "needs-pairing":
        // Nothing is dialled while the PIN is typed; the request goes as the control stream opens.
        this.pendingPin = pin;
        this.set({ kind: "pairing", origin });
        this.dial();
        return;
      case "forgotten":
      case "pair-refused": {
        this.pendingPin = pin;
        // What is stored names a pairing the host no longer honours; keeping it would route the
        // reconnect back through the credential the host just refused.
        pf.hosts.unpair(origin);
        void this.connect(this.target ?? origin, { expectFingerprint: this.expect });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Ask for access without a PIN: someone approves this browser in the host's console. Valid
   * where `pair` is, and the same reconnect applies, checked against the host this connect
   * verified: a request proves only this device, never the host. It goes once `prove` has read
   * the identity an approval pins, as a PIN does. Approval streams `opts` on this connection; a
   * denial or a request nobody answers ends in `pair-refused` with the host's reason. An approval
   * whose stream the host can't place ends in `paired`: the device is in, and the next connect
   * picks the profile and readies its seat first. One the host then turns away (busy, a setup
   * that failed) ends in `error` with its sentence, the host pinned. The request offers every
   * codec this browser decodes, as `startStream` does, since its `Hello` is the stream's.
   */
  requestAccess(opts: StreamOptions): void {
    const origin = this.origin;
    const kind = this.state.kind;
    if (!origin || (kind !== "needs-pairing" && kind !== "forgotten" && kind !== "pair-refused")) return;
    this.refused = 0;
    this.fellBackFrom = 0;
    this.offer(false);
    this.pendingKnock = opts;
    if (kind === "needs-pairing") {
      this.set(this.awaiting(origin));
      this.dialBox();
      return;
    }
    const known = pf.hosts.fingerprint(origin) ?? this.expect;
    pf.hosts.unpair(origin);
    void this.connect(this.target ?? origin, { expectFingerprint: known });
  }

  /** `awaiting-approval`, with this device's code once its key is loaded: the first 16 hex
   *  digits of the fingerprint the host knows it by, upper case, in fours. */
  private awaiting(origin: string): EngineState {
    const p = this.mod._malloc(64);
    try {
      const hex = this.mod._pf_device_fingerprint_hex(p) ? UTF8.decode(this.mod.HEAPU8.subarray(p, p + 16)) : "";
      const code = hex.toUpperCase().match(/.{4}/g)?.join(" ");
      return { kind: "awaiting-approval", origin, name: this.deviceName, ...(code ? { code } : {}) };
    } finally {
      this.mod._free(p);
    }
  }

  /** Withdraw a request for access. The host drops it with the connection, so an approval that
   *  lands later admits nothing. */
  cancelRequest(): void {
    const origin = this.origin;
    if (!origin || this.state.kind !== "awaiting-approval") return;
    this.pendingKnock = null;
    this.knockSince = 0;
    this.stopSession();
    this.mod._pf_wt_close?.();
    this.set({ kind: "needs-pairing", origin });
  }

  /** The name this device pairs and asks for access under. */
  private get deviceName(): string {
    return this.opts.deviceName ?? deviceName();
  }

  private sendPairRequest(pin: string): void {
    if (!this.origin) return;
    const name = this.deviceName;
    this.pairing = true;
    this.settled = false;
    this.signing = false;
    withStr(this.mod, [pin, name], (p, pl, n, nl) => this.mod._pf_pair_begin(p, pl, n, nl));
    this.pumpSign();
    this.set({ kind: "pairing", origin: this.origin });
  }

  /**
   * Start streaming. Valid from `ready`, and from `profile-locked` with the unlock it asks for.
   * Dials the plane; `Hello` goes as its control stream opens.
   *
   * `launch` names a library title to open (its `id`); the host resolves it on the real-display
   * source and streams the desktop otherwise. Left unset, the desktop streams.
   */
  startStream(opts: StreamOptions): void {
    if (!this.origin || (this.state.kind !== "ready" && this.state.kind !== "profile-locked")) return;
    // The unlock goes to wasm now and is not kept: a restart or a redirect dials without it.
    const { unlock, ...stream } = opts;
    this.unlocking = this.holdUnlock(unlock);
    this.refused = 0;
    this.fellBackFrom = 0;
    this.redial = new Redial();
    this.offer(false);
    this.set({ kind: "starting", origin: this.origin });
    this.streamed = stream;
    this.pendingStream = stream;
    this.dialBox();
  }

  /** Hand the next `Hello` its unlock: `given`, else what the console's prompt typed for this
   *  launch. This page's copy in the wasm heap is wiped. True when one is held. */
  private holdUnlock(given: StreamOptions["unlock"]): boolean {
    if (!given) return this.mod._pf_console_unlock?.() === 1;
    const bytes = new TextEncoder().encode(given.secret);
    const p = this.mod._malloc(bytes.length);
    try {
      this.mod.HEAPU8.set(bytes, p);
      return this.mod._pf_session_unlock?.(p, bytes.length, given.stay ? 1 : 0) === 1;
    } finally {
      this.mod.HEAPU8.fill(0, p, p + bytes.length);
      bytes.fill(0);
      this.mod._free(p);
    }
  }

  /**
   * What the next `Hello` offers: this browser's codecs less those it refused, the player's pick
   * first, and HDR unless `sdr`. HDR is asked per stream: the window may have moved to another
   * display, and the plane may have been switched to WebGL2, since the last one. A canvas that
   * already holds WebGL2 keeps it, whatever the setting now says.
   */
  private offer(sdr: boolean): void {
    const backend = planeBackend(this.opts.videoCanvas, this.tunable.videoBackend);
    const hdr = !sdr && this.tunable.hdr && this.codecs.tenBit && hdrDisplay(backend, this.gpu);
    this.mod._pf_session_codecs?.(this.codecs.mask & ~this.refused, hdr ? 1 : 0, CODEC_BIT[this.tunable.codec]);
  }

  /** The same stream again on a fresh connection, offering what `offer` allows now. The title
   *  keeps running on the host, and a redial stays one. False when no stream is up to restart. */
  private restart(sdr: boolean): boolean {
    const origin = this.origin;
    const opts = this.streamed;
    const s = this.state;
    if (!origin || !opts || (s.kind !== "streaming" && s.kind !== "starting")) return false;
    this.stopSession();
    this.offer(sdr);
    this.set({ kind: "starting", origin, ...(s.kind === "starting" && s.lost ? { lost: true } : {}) });
    this.pendingStream = opts;
    this.dialBox();
    return true;
  }

  /** The stream's link was lost, or a redial of it did not connect: dial the stream again once
   *  the budget's wait is over. False once the budget is spent, or with no stream to dial. */
  private redialLost(): boolean {
    const origin = this.origin;
    const wait = origin && this.streamed ? this.redial.next(performance.now()) : null;
    if (!origin || wait === null) return false;
    this.stopSession();
    this.set({ kind: "starting", origin, lost: true });
    this.redialTimer = setTimeout(() => this.restart(false), wait);
    return true;
  }

  /** The browser converted an HDR frame itself, which nothing here can undo: the same stream in
   *  SDR. `hdrDisplay` now says no for this browser build, so this happens once. */
  private restartInSdr(): void {
    if (this.restart(true)) this.sdrNotice = true;
  }

  /** The browser cannot show `codec`, one `CODEC_*` bit, or any codec when every bit is set (no
   *  plane can be made). Another codec on offer takes over, once per codec per stream the player
   *  starts. With none left the stream ends, naming the codec, and the title keeps running on the
   *  host, as on a Leave. */
  private undecodable(codec: number): void {
    const origin = this.origin;
    if (!origin || (this.state.kind !== "streaming" && this.state.kind !== "starting")) return;
    const fresh = (this.refused & codec) === 0;
    this.refused |= codec;
    if (fresh && (this.codecs.mask & ~this.refused) !== 0 && this.restart(false)) {
      this.fellBackFrom = codec;
      return;
    }
    const one = CODEC_NAME[codec];
    const message = one
      ? words.ended_no_codec({ codec: one })
      : words.ended_decode_failed({ codec: CODEC_NAME[this.video?.snapshot().codec ?? 0] ?? "" });
    this.stopSession();
    // `error` before the close, so the close it answers with finds nothing left to report.
    this.set({ kind: "error", origin, message });
    this.mod._pf_wt_close?.();
  }

  /** Dial the host this engine connected to, with the credential bound to its plane again. */
  private dialBox(): void {
    this.seatPlane = null;
    this.doorPath = null;
    this.bindAndDial(this.plane?.cert_hash_sha256 ?? "");
  }

  /** Dial now when the credential is bound to `hash` and ready; else bind it, and `onDeviceReady`
   *  dials. Re-binding when a previous dial left a non-ready phase (for example a stale
   *  `NEEDS_SIGNATURE`) resets wasm's credential phase so the next `AuthChallenge` is not ignored. */
  private bindAndDial(hash: string): void {
    if (!hash || (hash === this.boundHash && this.mod._pf_cred_phase() === CRED.READY)) return this.dial();
    this.bindKey(hash);
  }

  /** Load the device key bound to `hash`; `onDeviceReady` or `onDeviceFailed` answers. A paired
   *  host's record names the key; an unpaired host from 0.49 on pairs the v2 key. */
  private bindKey(hash: string): void {
    this.boundHash = hash;
    this.keyEpoch = this.epoch;
    this.signing = false;
    const h = this.origin ? pf.hosts.all()[this.origin] : undefined;
    const v2 = h?.fingerprint ? h.deviceKey === "v2" : !!this.plane?.browser_cert_der;
    this.mod.__pfKeySlot = v2 ? "device-v2" : "device";
    withStr(this.mod, [hash], (p) => this.mod._pf_device_init(p));
  }

  /**
   * The host is a door and this profile plays on a seat of the box: dial the seat's browser
   * plane once, pinning the hash the door vouched for over this pinned connection, and say
   * `Hello` there. The device credential binds to that plane's certificate, as to any. A door
   * redirects only a device it admitted, so a request for access it answers this way is
   * approved: the host is pinned as an approval pins it, and the stream starts.
   */
  private onRedirect(port: number, certHash: string): void {
    const origin = this.origin;
    const opts = this.streamed;
    const kind = this.state.kind;
    if (!origin || !opts || (kind !== "starting" && kind !== "awaiting-approval")) return;
    if (this.seatPlane || certHash.length !== 64) {
      this.stopSession();
      return this.set({ kind: "error", origin, message: words.browser_reply_unreadable() });
    }
    if (kind === "awaiting-approval") {
      this.knockSince = 0;
      this.pinApproved(origin);
      this.set({ kind: "starting", origin });
    }
    // The door closes this connection next; closing it first keeps that close from ending the
    // dial while the credential rebinds.
    // The seat is on the same host as the door: its dial takes the path the door's chose.
    const door = this.carrierKind;
    this.doorPath = door === "wt" || door === "rtc" ? { kind: door, address: this.address } : null;
    this.mod._pf_wt_close?.();
    this.mod._pf_session_reset?.();
    this.seatPlane = { port, certHash };
    this.pendingStream = opts;
    this.bindAndDial(certHash);
  }

  /** Send `Hello`, with the video plane up to take what answers it. */
  private hello(opts: StreamOptions): void {
    // Off the decoder's own callback: the restart closes that decoder.
    this.video ??= new VideoPipe(
      this.mod,
      this.opts.videoCanvas,
      this.tunable.videoBackend,
      () => setTimeout(() => this.restartInSdr(), 0),
      (codec) => this.undecodable(codec),
    );
    this.video.attach();
    this.videoSince = performance.now();
    this.videoStartTold = false;
    this.watchedAt = performance.now();
    this.watches = 0;
    this.watchedMs = null;
    this.echoes = [];
    this.mod.__pfOnClockEcho = (t1) => this.onClockEcho(t1, performance.now());
    // A page already fullscreen locks the keyboard again for this stream, as `fullscreen` does.
    if (globalThis.document?.fullscreenElement) void keyboardLock()?.lock?.()?.catch(() => {});
    this.tier = this.tunable.statsTier;
    this.hud = null;
    // The session before this one took the charge it was told with it.
    this.tellBattery();
    this.lastDropped = 0;
    this.quality = "starting";
    // The wasm frame count starts again at zero with each session.
    this.lastFrames = 0;
    this.lastSecond = performance.now();
    this.launchNotice = this.sdrNotice
      ? { text: words.browser_notice_no_hdr(), at: performance.now() }
      : null;
    this.sdrNotice = false;
    this.access = { seq: 0, grants: 0, deadline: null };
    this.accessNotice = null;
    this.mod._pf_session_audio?.(this.tunable.audio ? this.surround : 2);
    const mm = opts.displayMm;
    this.mod._pf_session_display_mm?.(mm ? mm[0] : 0, mm ? mm[1] : 0);
    this.mod._pf_session_stamp_error_us?.(this.stampErrorUs);
    // An RTP track carries the codecs its answer took, and its rate is the host bridge's to set.
    const carrier = this.mod.__pfCarrier;
    const rtp = carrier instanceof RtcCarrier && carrier.rtpVideo;
    // The audio track is stereo Opus: the plane must not encode surround for it.
    if (carrier instanceof RtcCarrier && carrier.rtpAudio) this.mod._pf_session_audio?.(2);
    this.mod._pf_session_external_video?.(rtp ? 1 : 0);
    if (rtp) {
      // What the answer took, the player's pick first when it is among them: the browser's
      // WebRTC decodes these, whatever WebCodecs would.
      const mask = carrier.rtpCodecs || CODEC_BIT.h264;
      this.mod._pf_session_codecs?.(mask, 0, CODEC_BIT[this.tunable.codec] & mask);
    }
    else if (this.rtpCodecs) this.offer(false);
    this.rtpCodecs = rtp;
    const id = opts.launch?.id ?? "";
    const profile = opts.profile ?? "";
    withStr(this.mod, [id, this.deviceName, profile], (p, len, n, nl, pr, prl) =>
      this.mod._pf_session_hello(
        opts.width,
        opts.height,
        opts.fps ?? 60,
        opts.bitrateKbps ?? 0,
        id ? p : 0,
        id ? len : 0,
        n,
        nl,
        profile ? pr : 0,
        profile ? prl : 0,
        opts.takeOver ? 1 : 0,
      ),
    );
  }

  /**
   * Change what can change without a new engine. The pointer mode and the deadzone reach the
   * live input pipe at once. Input turned off lets go of the host and detaches; the frame loop
   * attaches it again once it is back on. The video backend and whether audio plays are read when
   * the next session starts, because both own a pipeline that cannot be swapped under a running
   * decoder.
   */
  configure(next: Partial<TunableOptions>): void {
    const was = this.tunable;
    this.tunable = { ...was, ...next };
    if (!this.tunable.captureInput && this.input) {
      this.input.detach();
      this.input = null;
    }
    this.input?.tune({
      pointer: this.tunable.pointer,
      deadzone: this.tunable.deadzone,
      invertScroll: this.tunable.invertScroll,
      rawMouse: this.tunable.rawMouse,
      touchMode: this.tunable.touchMode,
    });
    // A tier picked in settings mid-stream replaces whatever the chord left.
    if (this.tunable.statsTier !== was.statsTier) this.tier = this.tunable.statsTier;
    this.hud = this.readHud();
  }

  /** This session's overlay tier; `off` hides it. The next stream starts from settings again. */
  setStatsTier(tier: StatsTier): void {
    this.tier = tier;
    this.hud = this.readHud();
  }

  /** Off → Compact → Normal → Detailed → Off, for this session. */
  cycleStats(): void {
    this.setStatsTier(STATS_TIERS[(STATS_TIERS.indexOf(this.tier) + 1) % STATS_TIERS.length] ?? "off");
  }

  /** Hand the statistics this device's charge. */
  private tellBattery(): void {
    const b = this.battery;
    this.mod._pf_hud_battery(b ? Math.round(b.level * 100) : -1, b?.charging ? 1 : 0);
  }

  /** The last closed window as a panel, at this session's tier and vocabulary. */
  private readHud(): StatsPanel | null {
    const len = this.mod._pf_hud_panel(STATS_TIERS.indexOf(this.tier), this.tunable.advancedStats ? 1 : 0);
    if (!len) return null;
    const ptr = this.mod._pf_hud_panel_ptr();
    const panel = decodeStatsPanel(UTF8.decode(this.mod.HEAPU8.subarray(ptr, ptr + len)));
    // For a player who wonders why this stream is laggier than the network suggests. Compact has
    // no foot to say it in.
    if (panel?.kind === "grid") {
      const path = this.pathLine();
      if (path) panel.notes.push({ role: "muted", text: path });
    }
    return panel;
  }

  /** Which path the stream rides, for a player who wonders why it is laggier than the network
   *  suggests: direct to an address, WebRTC, or the page server's bridge. */
  private pathLine(): string | null {
    if (this.carrierKind === "ws") return words.browser_overlay_carrier_ws();
    if (this.carrierKind === "rtc") return words.browser_overlay_path_webrtc();
    if (this.carrierKind === "wt" && this.address) return words.browser_overlay_path_direct({ address: this.address });
    return null;
  }

  /** What the engine is currently tuned to. */
  get tuning(): TunableOptions {
    return { ...this.tunable };
  }

  /** Take or release the pointer. Must be called from a user gesture to take it — that is a
   *  browser rule, not this engine's. */
  capturePointer(on: boolean): void {
    this.input?.capture(on);
  }

  /**
   * Ask the host for a different stream size. Valid only while streaming.
   *
   * Deliberately a verb rather than something the engine does when the canvas changes: the host
   * rebuilds its capture pipeline to answer, and on the wlroots reference host that recreates
   * the output. Whoever calls this decides that the disruption is worth it.
   */
  reconfigure(width: number, height: number, fps: number, displayMm?: [number, number] | null): void {
    if (this.state.kind !== "streaming") return;
    // Odd dimensions have no 4:2:0 chroma grid and the host refuses them outright.
    const even = (px: number) => Math.max(2, Math.floor(px) & ~1);
    if (displayMm !== undefined) {
      this.mod._pf_session_display_mm?.(displayMm ? displayMm[0] : 0, displayMm ? displayMm[1] : 0);
    }
    this.mod._pf_session_reconfigure?.(even(width), even(height), Math.max(1, Math.round(fps)));
  }

  /**
   * Enter or leave fullscreen; toggles when `on` is omitted. Entering needs a user gesture. In
   * fullscreen the keyboard is locked where the browser offers it (Chromium), so system shortcuts
   * such as Alt+Tab reach the host.
   */
  fullscreen(on = !document.fullscreenElement): void {
    const keyboard = (navigator as { keyboard?: { lock?: () => Promise<void>; unlock?: () => void } }).keyboard;
    // An iPhone has no element fullscreen at all, and the call would throw before anything else.
    if (on && !document.fullscreenElement && document.documentElement.requestFullscreen) {
      void document.documentElement
        .requestFullscreen()
        .then(() => keyboard?.lock?.())
        .catch(() => {});
    } else if (!on && document.fullscreenElement) {
      keyboard?.unlock?.();
      void document.exitFullscreen().catch(() => {});
    }
  }

  /** One of `SHORTCUT_ACTIONS`. A pad's Release input also leaves fullscreen: a pad has no Esc. */
  private shortcut(action: Action, device: Device): void {
    switch (action) {
      case "stats":
        return this.cycleStats();
      case "ring":
        for (const l of this.menuListeners) l();
        return;
      case "release_input":
        this.capturePointer(false);
        if (device === "pad") this.fullscreen(false);
        return;
      case "mouse_mode":
        return this.configure({ pointer: this.tunable.pointer === "capture" ? "absolute" : "capture" });
      case "mic":
        return this.toggleMic();
      case "fullscreen":
        return this.fullscreen();
      case "end_stream":
        return this.leave(true);
      case "disconnect_linger":
        return this.leave(false);
    }
  }

  /** Turn the microphone on or off for this session. On needs a gesture: the browser asks. */
  toggleMic(): void {
    if (this.state.kind !== "streaming") return;
    this.mic ??= new MicPipe(this.mod);
    if (this.mic.state === "on" || this.mic.state === "starting") this.mic.stop();
    else void this.mic.start();
  }

  // --- virtual controller & soft keyboard -------------------------------------------------

  /** Compute virtual pad controls from Rust (`pf_client_core::virtual_pad`) for a logical layer
   *  `width` × `height` (container dimensions divided by `cfg.scale`). */
  virtualPadLayout(cfg: PadConfig, width: number, height: number): PadControl[] {
    return computePadLayout(this.mod, cfg, width, height);
  }

  /** Evaluate 8-way D-pad button bits in Rust for a touch offset `(dx, dy)` (`+y` down). */
  virtualPadDpad(dx: number, dy: number, dead: number): number {
    return evalPadDpad(this.mod, dx, dy, dead);
  }

  /** Evaluate analogue stick wire pair `(x, y)` (`-32767..32767`, `+y` up) in Rust. */
  virtualPadStick(dx: number, dy: number, radius: number, dead: number): [number, number] {
    return evalPadStick(this.mod, dx, dy, radius, dead);
  }

  /** Evaluate trigger pull (`0..255`) in Rust. */
  virtualPadTrigger(y: number, h: number): number {
    return evalPadTrigger(this.mod, y, h);
  }

  /** Pick the lowest free wire pad slot `0..15` not occupied by a physical standard gamepad. */
  private pickVpadSlot(): number | null {
    const taken = new Set<number>();
    if (typeof navigator !== "undefined" && typeof navigator.getGamepads === "function") {
      for (const g of navigator.getGamepads()) {
        if (g && g.mapping === "standard") taken.add(g.index);
      }
    }
    for (let i = 0; i < 16; i++) {
      if (!taken.has(i)) return i;
    }
    return null;
  }

  /** Attach the on-screen virtual Xbox 360 pad on the lowest free wire slot (slot 0 when no
   *  physical pad is connected). Idempotent while attached. */
  virtualPadAttach(): boolean {
    if (this.vpadSlot !== null) return true;
    const slot = this.pickVpadSlot();
    if (slot === null) return false;
    this.vpadSlot = slot;
    this.vpadState = { ...ZERO_PAD_STATE };
    this.mod._pf_gamepad_arrival(slot, padByte(this.mod, "xbox360"));
    // Wake the host's virtual pad lazily created on first event.
    this.mod._pf_gamepad(slot, 0, 0, 0, 0, 0, 0, 0);
    return true;
  }

  /** Send the latest virtual controller state to the host. Attaches automatically if live. */
  virtualPadUpdate(state: VirtualPadState): void {
    this.vpadState = { ...state };
    if (this.vpadSlot === null) {
      if (this.state.kind !== "streaming" || !this.virtualPadAttach()) return;
    }
    const s = this.vpadState;
    this.mod._pf_gamepad(this.vpadSlot!, s.buttons, s.lsX, s.lsY, s.rsX, s.rsY, s.lt, s.rt);
  }

  /** Flush all held virtual pad inputs and remove the virtual pad from the host. Idempotent. */
  virtualPadDetach(): void {
    if (this.vpadSlot === null) return;
    const slot = this.vpadSlot;
    this.vpadSlot = null;
    this.vpadState = { ...ZERO_PAD_STATE };
    this.mod._pf_gamepad(slot, 0, 0, 0, 0, 0, 0, 0);
    this.mod._pf_gamepad_remove(slot);
  }

  /** Send a single key press/release edge (`vk` is a Windows virtual-key code). */
  sendKeyEdge(vk: number, down: boolean): void {
    this.mod._pf_input(down ? 0 : 1, vk, 0, 0, 0);
  }

  /** Tap a virtual key (optionally holding Shift), e.g. from the mobile soft-keyboard bar. */
  sendKeyTap(vk: number, shift = false): void {
    if (shift) this.mod._pf_input(0, 0xa0, 0, 0, 0);
    this.mod._pf_input(0, vk, 0, 0, 0);
    this.mod._pf_input(1, vk, 0, 0, 0);
    if (shift) this.mod._pf_input(1, 0xa0, 0, 0, 0);
  }

  /** Send committed Unicode text (soft keyboard / IME). Uses `InputKind::TextInput` when the
   *  host advertises `HOST_CAP_TEXT_INPUT` (`0x04`), falling back to US VK synthesis otherwise. */
  sendText(text: string): void {
    const caps = this.mod._pf_session_host_caps?.() ?? 0;
    const supportsText = (caps & 0x04) !== 0;
    for (const ch of text) {
      if (ch === "\n") {
        this.sendKeyTap(0x0d);
        continue;
      }
      if (ch === "\t") {
        this.sendKeyTap(0x09);
        continue;
      }
      if (supportsText) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined) this.mod._pf_input(15, cp, 0, 0, 0);
      } else {
        const mapped = charToVk(ch);
        if (mapped) this.sendKeyTap(mapped.vk, mapped.shift);
      }
    }
  }

  /** Forget a host this browser knows. Its pairing on the host side is untouched. */
  forget(origin: string): void {
    pf.hosts.forget(origin);
    if (this.origin === origin) this.disconnect();
  }

  /**
   * Leave the host. `quit` ends the title too (End); without it the host keeps the game running
   * for this device to come back to (Leave). A PIN or a request for access still waiting on a
   * reconnect goes with it.
   */
  disconnect(quit = false): void {
    // Closed here for the code: `reset` closes with 0.
    this.mod._pf_wt_close?.(quit ? this.mod._pf_quit_close_code() : 0);
    this.pendingPin = null;
    this.pendingKnock = null;
    this.reset();
    this.set({ kind: "idle" });
  }

  /**
   * End the stream and stay with its host: `ready` again, so its library is a click away rather
   * than a reconnect. `quit` ends the title too. A stream that never had the management API — an
   * approved request for access — has nothing to stay with, and disconnects.
   */
  leave(quit = false): void {
    const { origin, host } = this;
    if (!origin || !host) return this.disconnect(quit);
    this.stopSession();
    this.pendingStream = null;
    // `ready` before the close, so the close it answers with finds nothing left to report.
    this.set({ kind: "ready", origin, host });
    this.mod._pf_wt_close?.(quit ? this.mod._pf_quit_close_code() : 0);
  }

  /** The management API of the host this engine is with, a live stream included: `ready`
   *  carries it too, but a stream's menu has nothing else to reach it through. */
  hostApi(): Host | null {
    return this.host;
  }

  /** The hosts this browser knows, most recent first. */
  knownHosts(): Array<pf.KnownHost & { origin: string }> {
    return pf.hosts.list();
  }

  /**
   * The gamepad console — `pf-console-ui` on the upper canvas, the shell every other punktfunk
   * client draws, with the page as its host. It speaks `pf_console_ui::bridge`'s JSON both ways:
   * `push` hands it the model, and what it raises arrives through `onEvent`. Only meaningful when
   * `uiCanvas` was given; a consumer with its own interface never calls it. The canvas must be
   * sized before `start`.
   */
  readonly console = {
    /** Bring the console up from the bridge's `CreateOptions`. `false` when the browser gave the
     *  canvas no WebGL2, or the options did not parse. */
    start: (options: unknown): boolean =>
      withStr(this.mod, [JSON.stringify(options)], (p, n) => this.mod._pf_start(p, n)) === 1,
    /** Draw one frame. The console has its own loop; the engine's is for the session. `false`
     *  when it drew none: an idle console skips some, and one behind a stream draws nothing. */
    frame: (width: number, height: number): boolean => this.mod._pf_frame(width, height) === 1,
    /** A key by its index in the console's table — see `KEYS` in `apps/web/src/ui/console.ts`.
     *  `true` when the console used it. */
    key: (index: number, shift: boolean, repeat: boolean): boolean =>
      this.mod._pf_key(index, shift ? 1 : 0, repeat ? 1 : 0) === 1,
    /** Typed text while the console edits a field. */
    text: (text: string): void => withStr(this.mod, [text], (p, n) => this.mod._pf_console_text(p, n)),
    /** A pointer event in canvas pixels; see `pf_console_pointer` for the kinds. */
    pointer: (kind: number, x: number, y: number, dy = 0): boolean => this.mod._pf_console_pointer(kind, x, y, dy) === 1,
    /** Every pad merged into one sample, once a frame: buttons as bits, the left stick +y down. */
    pad: (buttons: number, lx: number, ly: number): void => this.mod._pf_console_pad(buttons, lx, ly),
    /** Where the session the console asked for stands: 0 connecting, 1 streaming, 2 failed,
     *  3 ended, 4 reconnecting. */
    phase: (phase: number, message = ""): void =>
      withStr(this.mod, [message], (p, n) => this.mod._pf_console_phase(phase, p, n)),
    /** What the console shows; see `CONSOLE_STATE`. */
    state: (): number => this.mod._pf_console_state(),
    /** Draw without the blur behind pinned chrome, without motion (a still backdrop), or without
     *  the idle frame cap. For a cost sweep, which prices each; all `false` puts them back. */
    leaveOut: (blur: boolean, motion: boolean, cap = false): void =>
      this.mod._pf_console_leave_out((blur ? 1 : 0) | (motion ? 2 : 0) | (cap ? 4 : 0)),
    /** The wire byte for core's pad kind `name` (`padKind`), which the pads' `pref` takes. */
    padPref: (name: string): number => padByte(this.mod, name),
    /** One model update; `kind` is a `CONSOLE_PUSH` value. */
    push: (kind: number, value: unknown): void =>
      withStr(this.mod, [JSON.stringify(value ?? null)], (p, n) => this.mod._pf_console_push(kind, p, n)),
    /** One title's cover, encoded. */
    art: (id: string, bytes: Uint8Array): void => {
      const p = this.mod._malloc(bytes.length);
      try {
        this.mod.HEAPU8.set(bytes, p);
        withStr(this.mod, [id], (ip, il) => this.mod._pf_console_art(ip, il, p, bytes.length));
      } finally {
        this.mod._free(p);
      }
    },
    /** A profile's picture, encoded, under the URL `FetchAvatar` named. */
    avatar: (url: string, bytes: Uint8Array): void => {
      const p = this.mod._malloc(bytes.length);
      try {
        this.mod.HEAPU8.set(bytes, p);
        withStr(this.mod, [url], (up, ul) => this.mod._pf_console_avatar(up, ul, p, bytes.length));
      } finally {
        this.mod._free(p);
      }
    },
    /** One face for chars the console reported `missing`: TrueType, OpenType or WOFF. */
    font: (bytes: Uint8Array): void => {
      const p = this.mod._malloc(bytes.length);
      try {
        this.mod.HEAPU8.set(bytes, p);
        this.mod._pf_console_font(p, bytes.length);
      } finally {
        this.mod._free(p);
      }
    },
    /** What the console raised: a bridge event or `{cmd}`, parsed. One listener. */
    onEvent: (fn: (event: ConsoleEvent) => void): void => {
      this.mod.__pfOnConsole = (json) => {
        try {
          fn(JSON.parse(json) as ConsoleEvent);
        } catch (e) {
          console.error("punktfunk: console event", e);
        }
      };
    },
  };

  /** Stop the frame loop. The module stays loaded; a page that wants it gone reloads. */
  destroy(): void {
    this.disconnect();
    this.running = false;
    this.listeners.clear();
  }

  // --- internals -----------------------------------------------------------------------
  /** The last connection goes whole: its session and pipes, then its carrier, closed with 0 so a
   *  title keeps running. A closed carrier says nothing more, so nothing of it reaches the next
   *  connect. */
  private reset(): void {
    this.stopSession();
    this.mod._pf_wt_close?.();
    this.origin = null;
    this.plane = null;
    this.seatPlane = null;
    this.doorPath = null;
    this.direct = [];
    this.boundHash = null;
    this.proven = null;
    this.laterKeys = undefined;
    this.tunnel?.close();
    this.tunnel = null;
    this.host = null;
    this.pairing = false;
    this.settled = false;
    this.signing = false;
    this.knockSince = 0;
    this.pendingStream = null;
    clearTimeout(this.silence);
    this.fallback = null;
    this.epoch++;
    // `pendingPin` and `pendingKnock` survive: each is set right before the reconnect that calls
    // this. `connect` drops them for another host.
  }

  /**
   * The device key is loaded. The plane is dialled only to pair or to stream: the host gives a
   * session ten seconds to speak, so a browser looking at the library holds none, and `ready`
   * comes from pairing records here plus the management API. A key an older connect asked for
   * says nothing.
   */
  private onDeviceReady(): void {
    const origin = this.origin;
    if (!origin || this.keyEpoch !== this.epoch) return;
    if (this.pendingPin || this.pendingStream || this.pendingKnock) return this.dial();
    if (this.state.kind !== "connecting") return;
    const fingerprint = pf.hosts.fingerprint(origin);
    const device = this.mod.__pfDevice;
    if (!fingerprint || !device) return this.set({ kind: "needs-pairing", origin });
    this.checkHost(origin, fingerprint, device);
  }

  /** A request for access was approved: the host is pinned as a PIN pairing pins it. */
  private pinApproved(origin: string): void {
    const pin = this.provenPin();
    if (pin) pf.hosts.remember(origin, pin);
  }

  /** What pairing stores: `proven`'s pin when it was read over the plane the credential is bound
   *  to, and which device key the host now knows. `null` otherwise, and nothing is pinned. */
  private provenPin(): pf.KnownHost | null {
    const p = this.proven;
    if (!p || p.hash !== this.boundHash) return null;
    const v2 = this.mod.__pfKeySlot === "device-v2";
    return { ...p.pin, deviceKey: v2 ? "v2" : undefined, deviceName: undefined };
  }

  /** The device key could not be loaded or made, so nothing can sign for this browser. An older
   *  connect's failure says nothing. */
  private onDeviceFailed(): void {
    const origin = this.origin;
    if (!origin || this.keyEpoch !== this.epoch) return;
    this.set({
      kind: "error",
      origin,
      message: words.browser_device_key(),
    });
  }

  /** Open the plane. Only after `onDeviceReady`: the wasm side must already hold the key's SPKI.
   *  A paired host whose pass this page lacks gets one renewal first, which the bridge shows. The
   *  host's answer is due within `DIAL_BUDGET_MS` of the control stream's open. */
  private dial(renewed = false): void {
    const origin = this.origin;
    if (!origin || !this.plane) return;
    const fp = pf.hosts.fingerprint(origin);
    const bridge = typeof this.target === "object" ? this.target?.bridge : undefined;
    const host = this.host;
    if (!renewed && host && fp && bridge && !passFor(fp)) {
      // Without a pass the bridge carries a paired device in the pairing pool, closed at 3 min.
      // Any dial (stream, PIN, knock) resumes, unless the connect moved on meanwhile.
      const [epoch, kind] = [this.epoch, this.state.kind];
      void host.renewPass().then(() => {
        if (this.epoch === epoch && this.host === host && this.state.kind === kind) this.dial(true);
      });
      return;
    }
    // `/pf2` is the host's `punktfunk/2` session; a host older than 0.43 has no such path. A
    // door's seat answers on its own port of the same address.
    const port = this.seatPlane?.port ?? this.plane.port;
    const hash = this.seatPlane?.certHash ?? this.plane.cert_hash_sha256;
    const pin = this.opts.carrier;
    const dial = ++this.dials;
    // Each dial has its own budget, from its own control stream's open.
    this.dialBy = 0;
    const probes: Probe[] = [];
    this.choice = { dial, probes, skipped: null, direct_ms: null, direct_by: null, webrtc_ms: null };
    if (pin === "rtc" || pin === "ws") {
      this.chose(pin, "pinned");
      return this.openCarrier(pin, port, hash);
    }
    const door = this.seatPlane && !pin ? this.doorPath : null;
    if (door) {
      this.chose(door.kind, "door");
      return this.openCarrier(door.kind, port, hash, door.address ?? undefined);
    }
    // Direct UDP whenever a path exists: every address the host's plane answers at is raced,
    // and the session dials the first that opens. A bridge this page already fell back to is
    // not waited out again.
    const hosts = directHosts(this.planeHost ?? "", this.direct, null);
    // WebRTC's hole punch opens beside the race on every dial, and streams when it is faster.
    if (!pin && this.opts.startOn === "rtc" && this.plane?.rtc) {
      this.chose("rtc", "start");
      return this.openCarrier("rtc", port, hash);
    }
    const rtc = pin || this.opts.startOn === "wt" ? null : this.probeRtc(origin, port, hash);
    const skipped: PathWhy | null =
      Date.now() - (bridgedAt.get(origin) ?? -Infinity) < BRIDGED_MS
        ? "bridge-before"
        : !("WebTransport" in globalThis)
          ? "no-webtransport"
          : hosts.length === 0
            ? "no-address"
            : null;
    if (pin !== "wt" && skipped) {
      this.choice.skipped = skipped;
      return rtc ? this.settleRtc(dial, origin, port, hash, rtc, null) : this.afterDirect(port, hash);
    }
    const timeoutMs = this.opts.startOn === "wt" ? START_RACE_MS : RACE_MS;
    const racing = { timeoutMs, onProbe: (p: Probe) => probes.push(p), ping: (wt: WebTransport) => this.pingPath(wt) };
    void raceWebTransport(hosts, port, hash, racing).then((won) => {
      if (this.dials !== dial || this.origin !== origin) return rtc?.drop();
      if (rtc) return this.settleRtc(dial, origin, port, hash, rtc, won);
      if (this.choice) {
        this.choice.direct_ms = won?.rtt ?? null;
        this.choice.direct_by = won?.rttBy ?? null;
      }
      if (won) {
        this.chose("wt", pin === "wt" ? "pinned" : "direct");
        return this.openCarrier("wt", port, hash, won.host);
      }
      if (pin === "wt") {
        this.chose("none", "pinned");
        return this.set({ kind: "error", origin, message: words.browser_wt_refused() });
      }
      this.afterDirect(port, hash);
    });
  }

  /** The host's WebRTC carrier for the plane at `port`, feeding `feed`; `deferControl` opens
   *  its path but not the session. `null` while the host publishes no peer. */
  private rtcCarrier(
    origin: string,
    port: number,
    hash: string,
    feed: Feed,
    deferControl: boolean,
    media = true,
  ): RtcCarrier | null {
    const rtc = this.plane?.rtc;
    if (!rtc) return null;
    // A carrier beside the race shows its tracks only once it is the one the stream rides.
    const ours = () => this.mod.__pfCarrier === carrier;
    const carrier: RtcCarrier = new RtcCarrier(
      feed,
      {
        signal: `${origin}/api/v1/webrtc`,
        certHash: rtc.cert_hash_sha256,
        iceServers: rtc.ice_servers,
        port,
        planeHash: hash,
        ...(this.opts.rtcWaitSecs ? { waitMs: this.opts.rtcWaitSecs * 1000 } : {}),
        ...(this.opts.rtcTwins ? { twins: this.opts.rtcTwins } : {}),
        ...(media && this.opts.rtcVideo ? { video: true, onVideo: (t: MediaStreamTrack) => ours() && this.showRtpVideo(t) } : {}),
        ...(media && (this.opts.rtcAudio ?? this.opts.rtcVideo)
          ? { audio: true, onAudio: (t: MediaStreamTrack) => ours() && this.playRtpAudio(t) }
          : {}),
        ...(deferControl ? { deferControl: true } : {}),
      },
      serverFetch(pf.hosts.fingerprint(origin) ?? undefined),
    );
    return carrier;
  }

  /** Show the tracks `carrier` already has, now that the stream rides it. */
  private showTracks(carrier: RtcCarrier): void {
    if (carrier.videoTrack && this.opts.rtcVideo) this.showRtpVideo(carrier.videoTrack);
    if (carrier.audioTrack) this.playRtpAudio(carrier.audioTrack);
  }

  /** Take down the last carrier's RTP video and audio. */
  private dropRtpMedia(): void {
    this.rtpVideo?.remove();
    this.rtpVideo = null;
    this.rtpFrames = -1;
    this.rtpFramesAt = 0;
    this.rtpAudio?.remove();
    this.rtpAudio = null;
    this.rtpLast = null;
  }

  /** The host's WebRTC path opened beside the direct race, its session held until it is
   *  chosen. Nothing it says reaches the session before then. `null` without a peer. */
  private probeRtc(origin: string, port: number, hash: string): RtcProbe | null {
    let adopted = false;
    const ret = new Retirable(this.feed);
    const feed: Feed = {
      datagram: (b) => ret.datagram(b),
      control: (b) => ret.control(b),
      uni: (b) => ret.uni(b),
      controlReady: () => ret.controlReady(),
      controlEnded: () => ret.controlEnded(),
      closed: (code, reason) => {
        if (adopted) ret.closed(code, reason);
      },
    };
    const carrier = this.rtcCarrier(origin, port, hash, feed, true);
    if (!carrier) return null;
    let opened: Promise<void>;
    try {
      opened = carrier.open();
    } catch {
      return null;
    }
    const measured = opened.then(
      () => carrier.pingRtt().catch(() => null),
      () => null,
    );
    const late = new Promise<null>((r) => setTimeout(() => r(null), RTC_COMPARE_MS));
    return {
      rtt: Promise.race([measured, late]),
      opened: measured,
      adopt: () => {
        adopted = true;
        this.mod._pf_wt_close?.();
        clearTimeout(this.silence);
        const bridge = typeof this.target === "object" ? this.target?.bridge : undefined;
        this.fallback = bridge && !this.opts.carrier ? () => this.openCarrier("ws", port, hash) : null;
        this.dropRtpMedia();
        this.mod.__pfCarrier = carrier;
        this.carrierFeed = ret;
        this.carrierPlane = { port, hash };
        this.heardAt = 0;
        this.movedAt = 0;
        this.showTracks(carrier);
        this.carrierKind = "rtc";
        this.address = null;
        bridgedAt.delete(origin);
        carrier.openControl();
      },
      drop: () => carrier.close(0),
    };
  }

  /** The direct race's winner, or none, against the WebRTC path beside it: WebRTC streams only
   *  when its measured round trip is clearly shorter than the winner's. */
  private settleRtc(dial: number, origin: string, port: number, hash: string, rtc: RtcProbe, won: Won | null): void {
    const direct = won ? won.rtt : null;
    if (this.choice) {
      this.choice.direct_ms = direct;
      this.choice.direct_by = won?.rttBy ?? null;
    }
    // So close to the host WebRTC can never win, or a host that answers no pings: let it go,
    // ports and all.
    if (won && (won.rttBy !== "ping" || won.rtt <= RTC_FASTER_MS)) {
      rtc.drop();
      this.chose("wt", won.rttBy !== "ping" ? "direct-unpinged" : "direct-close");
      return this.openCarrier("wt", port, hash, won.host);
    }
    void (won ? rtc.rtt : rtc.opened).then((rtt) => {
      if (this.dials !== dial || this.origin !== origin) return rtc.drop();
      const faster =
        rtt !== null && (direct === null || (rtt <= direct * (1 - RTC_FASTER) && rtt <= direct - RTC_FASTER_MS));
      // A null WebRTC round trip: its peer did not connect, or answered no ping, within the wait.
      if (this.choice) this.choice.webrtc_ms = rtt;
      if (faster) {
        this.chose("rtc", won ? "webrtc-faster" : "no-direct");
        return rtc.adopt();
      }
      rtc.drop();
      if (won) {
        this.chose("wt", "direct-faster");
        return this.openCarrier("wt", port, hash, won.host);
      }
      this.afterRtc(port, hash);
    });
  }

  /** No direct path: the host's WebRTC peer punches through NAT, else the page server's bridge
   *  relays, else there is no way to the host. */
  private afterDirect(port: number, hash: string): void {
    if (this.plane?.rtc) {
      this.chose("rtc", "no-direct");
      return this.openCarrier("rtc", port, hash);
    }
    this.afterRtc(port, hash);
  }

  /** Report the connect being decided as taking `carrier`, once. A race that ran none reports
   *  why it ran none. */
  private chose(carrier: CarrierKind | "none", why: PathWhy): void {
    const c = this.choice;
    if (!c || c.dial !== this.dials) return;
    this.choice = null;
    const { dial: _dial, skipped, ...measured } = c;
    this.report({ kind: "path", ...measured, carrier, why: skipped ?? why });
  }

  private report(r: PathReport): void {
    console.info(`punktfunk: ${r.kind}`, r);
    this.opts.onReport?.(r);
  }

  /** Neither a direct path nor WebRTC: the page server's bridge, else no way to the host. */
  private afterRtc(port: number, hash: string): void {
    const origin = this.origin;
    if (!origin) return;
    const bridge = typeof this.target === "object" ? this.target?.bridge : undefined;
    this.chose(bridge ? "ws" : "none", "no-path");
    if (bridge) return this.openCarrier("ws", port, hash);
    // A browser without WebTransport never tried the port, so the port is not what failed.
    const said = "WebTransport" in globalThis ? words.browser_udp_unreachable({ port }) : words.browser_wt_refused();
    this.set({ kind: "error", origin, message: said });
  }

  /**
   * Dial `kind` and install it where the glue's shims reach it. A WebTransport that the browser
   * refuses, that never opens, or that stays silent for `WT_SILENCE_MS` gives way to the page
   * server's bridge when the target has one; the carrier that opens is remembered for the origin.
   */
  private openCarrier(kind: CarrierKind, port: number, hash: string, address?: string): void {
    const origin = this.origin;
    if (!origin) return;
    // One connection at a time. A dial while the last one is still up — the reconnect after a
    // pairing ceremony, before the host's own close lands — must not inherit its control stream,
    // nor its RTP video over the canvas.
    this.mod._pf_wt_close?.();
    this.dropRtpMedia();
    clearTimeout(this.silence);
    const bridge = typeof this.target === "object" ? this.target?.bridge : undefined;
    const rtc = this.plane?.rtc;
    // What a carrier that never opens gives way to: WebRTC after a direct dial, the bridge after
    // either. A pinned carrier gives way to nothing.
    const next: CarrierKind | null = this.opts.carrier
      ? null
      : kind === "wt"
        ? rtc
          ? "rtc"
          : bridge
            ? "ws"
            : null
        : kind === "rtc" && bridge
          ? "ws"
          : null;
    const fallback = next ? () => this.openCarrier(next, port, hash) : null;
    this.fallback = fallback;
    this.heardAt = 0;
    this.movedAt = 0;
    const feed = new Retirable(this.feed);
    this.carrierFeed = feed;
    this.carrierPlane = { port, hash };
    const carrier =
      kind === "wt"
        ? new WtCarrier(feed, `https://${address ?? this.planeHost}:${port}/pf2`, hash)
        : kind === "rtc"
          ? this.rtcCarrier(origin, port, hash, feed, false)
          : bridge
            ? new WsCarrier(feed, bridgeUrl(bridge, port, hash), passFor(pf.hosts.fingerprint(origin)))
            : null;
    let opening: Promise<void> | null = null;
    if (carrier) {
      this.mod.__pfCarrier = carrier;
      this.carrierKind = kind;
      this.address = kind === "wt" ? (address ?? this.planeHost) : null;
      try {
        opening = carrier.open();
      } catch {
        // The browser would not even dial.
      }
    }
    if (!carrier || !opening) {
      if (fallback) return fallback();
      bridgedAt.delete(origin);
      // No carrier at all is a browser without WebTransport and a target without the bridge.
      const said = carrier && kind !== "wt" ? words.browser_bridge_unopened() : words.browser_wt_refused();
      return this.set({ kind: "error", origin, message: said });
    }
    // WebTransport opens in a round trip or not at all; WebRTC takes its own time to punch.
    if (fallback && kind === "wt") {
      this.silence = setTimeout(() => this.mod.__pfCarrier === carrier && fallback(), WT_SILENCE_MS);
    }
    opening.then(
      () => {
        clearTimeout(this.silence);
        this.fallback = null;
        if (kind === "ws") bridgedAt.set(origin, Date.now());
        else bridgedAt.delete(origin);
      },
      // A carrier a newer dial replaced fails into nothing.
      () => this.mod.__pfCarrier === carrier && this.onClosed(NEVER_OPENED, ""),
    );
  }

  /** The control stream is open: say what this dial was for. A request for access or a PIN goes
   *  once `prove` has read the identity it pins, and only on the dial that read was for. */
  private onControlStream(): void {
    const origin = this.origin;
    if (!origin) return;
    this.dialBy = performance.now() + DIAL_BUDGET_MS;
    const stream = this.pendingStream;
    this.pendingStream = null;
    if (stream) return this.hello(stream);
    const knock = this.pendingKnock;
    const pin = this.pendingPin;
    this.pendingKnock = null;
    this.pendingPin = null;
    // A dial with nothing to say would be closed by the host within ten seconds anyway.
    if (!knock && !pin) return this.mod._pf_wt_close?.();
    const [epoch, carrier, kind, hash] = [this.epoch, this.mod.__pfCarrier, this.state.kind, this.boundHash ?? ""];
    const stale = () => this.epoch !== epoch || this.mod.__pfCarrier !== carrier || this.state.kind !== kind;
    // Nothing went out, so the host keeps nothing: the dial ends here.
    const end = (state: EngineState) => {
      this.stopSession();
      this.set(state);
      this.mod._pf_wt_close?.();
    };
    void this.prove(hash).then(
      (proven) => {
        if (stale()) return;
        if (!proven) return end({ kind: "pair-refused", origin, reason: words.pair_failed() });
        this.proven = { hash, pin: proven };
        if (knock) {
          this.streamed = knock;
          this.knockSince = performance.now();
          this.set(this.awaiting(origin));
          return this.hello(knock);
        }
        if (pin) this.sendPairRequest(pin);
      },
      (e: unknown) => {
        if (!stale()) end({ kind: "untrusted", origin, reason: message(e) });
      },
    );
  }

  /**
   * The identity a PIN or a request for access pins, read before either goes out. Over direct
   * WebTransport it is the plane's own copy, through `/mgmt` on the plane `hash` names, read up to
   * `PLANE_READS` times; over the WebSocket bridge or WebRTC (whose DTLS fingerprint `RtcCarrier`
   * already verified against `plane.rtc.cert_hash_sha256`), the page server's copy, which that
   * server bound to the plane. `null` when no copy arrived, or when the copy names another hash:
   * only the holder of `hash` answers over it, so that is a plane rotated meanwhile. Throws when
   * the identity doesn't sign the hash.
   */
  private async prove(hash: string): Promise<pf.KnownHost | null> {
    const plane = this.plane;
    if (!plane) return null;
    const url = `https://${this.address ?? this.planeHost}:${plane.port}/mgmt`;
    let copy = this.carrierKind === "ws" || this.carrierKind === "rtc" ? plane : null;
    for (let i = 0; !copy && i < PLANE_READS; i++) copy = await readPlane(url, hash);
    if (!copy) return null;
    if (copy.cert_hash_sha256?.toLowerCase() !== hash.toLowerCase()) return null;
    return pf.pairedPin(copy);
  }

  /**
   * The management API is what knows whether the host still accepts this device, so `ready`
   * waits for it. A 401: unpaired there. Too many requests: an error. Any other failure leaves
   * streaming possible.
   */
  private checkHost(origin: string, fingerprint: string, device: NonNullable<PunktfunkModule["__pfDevice"]>): void {
    const record = pf.hosts.all()[origin];
    // A host from 0.49 on takes the v2 key in place of the P-256 one this browser paired with.
    const v2 = this.mod.__pfNextDevice;
    const next = v2 && this.plane?.browser_cert_der && !record?.deviceKey
      ? { signer: v2, kept: () => this.keptNextKey(origin, device) }
      : undefined;
    const at = { fingerprint: record?.deviceName, next };
    const host = new Host(origin, fingerprint, device, this.tunnel ?? undefined, at);
    this.host = host;
    void Promise.all([host.info(), host.planeAddresses()]).then(
      ([h, direct]) => {
        pf.hosts.remember(origin, { name: h.hostname });
        if (this.host === host) this.direct = direct;
        this.settle(host, origin);
      },
      (e: unknown) => this.settle(host, origin, e),
    );
  }

  /**
   * The host keeps the v2 key as this browser's next one, under the P-256 key's fingerprint.
   * The next dial binds the v2 key, and its first signature retires the P-256 one there.
   */
  private keptNextKey(origin: string, paired: NonNullable<PunktfunkModule["__pfDevice"]>): void {
    void fingerprintOf(paired).then((deviceName) => {
      pf.hosts.remember(origin, { deviceKey: "v2", deviceName });
      if (this.origin === origin) this.boundHash = null;
    });
  }

  /** `ready` once the management API has answered for this connection, or what it refused. */
  private settle(host: Host, origin: string, e?: unknown): void {
    if (this.host !== host || this.origin !== origin) return;
    if (e instanceof DeviceRefused && e.status === 401) return this.set({ kind: "forgotten", origin });
    if (e instanceof VersionSkew) return this.set({ kind: "error", origin, message: e.message, skew: true });
    if (e instanceof TooMany) return this.set({ kind: "error", origin, message: e.message });
    this.set({ kind: "ready", origin, host });
  }

  /**
   * The host is closing, or has. Reaches here twice for one close — `Refused` on the control
   * plane first, then the transport's own close — and the first one settles the state: the
   * second finds it already in a terminal kind and leaves it. Core names and classes the close by
   * its code, and `sessionEnd` says what that means for a stream; a lost one is dialed again
   * while the redial budget lasts. A pairing ends in its ceremony's verdict, else refused. A
   * request for access ends refused unless the host said `Pending` first. A dial that never
   * opened names the port to check, or the page's server for the bridge. A close in `idle` is
   * this engine's own `disconnect`.
   */
  private onClosed(code: number, reason: string): void {
    const origin = this.origin;
    const s = this.state;
    if (!origin || s.kind === "idle") return;
    // The bridge failed here: the next dial tries WebTransport first again.
    if (code < 0 && this.carrierKind === "ws") bridgedAt.delete(origin);
    const token = this.closeToken(code);
    const heard = reason.trim();
    // The host's sentence, else core's message for the token: the host sends most codes alone.
    const said = heard || (token ? hostWord(`reject_${token.replaceAll("-", "_")}`, null, "") : "");
    if (code === NEVER_OPENED && this.fallback) return this.fallback();
    const streamed = s.kind === "streaming" || (s.kind === "starting" && !!s.lost);
    const end = sessionEnd({ code, cls: this.mod._pf_close_class(code), token, said, streamed, host: this.host });
    if (end.kind === "lost") {
      // A lost connection, not a close: the host keeps the session a while for a new one, so a
      // move comes before a redial.
      if (code < 0 && s.kind === "streaming" && (this.carrierKind === "wt" || this.carrierKind === "rtc")) {
        void this.move("lost").then((moved) => {
          if (moved || this.origin !== origin || this.redialLost()) return;
          this.stopSession();
          this.set({ kind: "error", origin, message: words.ended_lost(), lost: true });
        });
        return;
      }
      if (this.redialLost()) return;
      this.stopSession();
      return this.set({ kind: "error", origin, message: words.ended_lost(), lost: true });
    }
    if (end.kind === "unopened") {
      this.stopSession();
      return this.set({
        kind: "error",
        origin,
        message:
          this.carrierKind === "ws"
            ? words.browser_bridge_unopened()
            : words.browser_udp_unreachable({ port: this.seatPlane?.port ?? this.plane?.port ?? "?" }),
      });
    }
    switch (this.state.kind) {
      case "awaiting-approval": {
        this.knockSince = 0;
        // A knock sends `Pending` before any verdict, and a placement refusal comes only after
        // admission: either marks a host that admitted this device. A device the host already
        // knows gets no `Pending`. Read before `stopSession` resets the count.
        const pending = (this.mod._pf_session_pending?.() ?? 0) > 0;
        const admitted = code > 0 && !PAIR_REFUSED.has(token) && (pending || PLACEMENT_REFUSED.has(token));
        this.stopSession();
        // Denied, unanswered, replaced by a newer request, or lost: the host's sentence says which.
        if (!admitted) return this.set({ kind: "pair-refused", origin, reason: said || ended(code) });
        this.pinApproved(origin);
        // Paired now, so the transport's own close that follows finds nothing to report.
        if (PLACEMENT_REFUSED.has(token)) return this.set({ kind: "paired", origin });
        // Admitted, then turned away (busy, a setup that failed): the stream's own refusal.
        break;
      }
      // No connection is open here: a close is the one `cancelRequest` or `leave` just made.
      case "needs-pairing":
      case "ready":
        return;
      case "pairing":
        // The ceremony's verdict wins, even one the frame loop has not read yet. Any other close
        // ends the pairing: a gate's refusal in its sentence, the rest as a pairing not finished.
        this.pumpCredential();
        if (this.settled) return;
        this.settled = true;
        this.pairing = false;
        return this.set({ kind: "pair-refused", origin, reason: PAIR_REFUSED.has(token) ? said : words.pair_failed() });
      case "paired":
      case "pair-refused":
      case "untrusted":
      case "forgotten":
      case "profile-locked":
      case "unreachable":
      case "error":
        return;
      default:
        break;
    }
    // The management API still answers, so the prompt's dial needs no new connect. Only the
    // host's own sentence goes with it: without one, the prompt asks for the password.
    if (end.kind === "locked") {
      this.stopSession();
      this.pendingStream = null;
      return this.set({ kind: "profile-locked", origin, host: end.host, ...(heard ? { said: heard } : {}) });
    }
    if (end.kind === "denied") return this.set({ kind: "forgotten", origin });
    // The code of a close with no name goes to the log a player sends, never to the screen.
    if (!token) console.warn("punktfunk: session closed", code, heard);
    this.stopSession();
    this.set({ kind: "error", origin, message: end.message, ...(end.clean ? { clean: true } : {}) });
  }

  /** Core's token for close `code` (`punktfunk_core::reject`), empty for a code core does not
   *  name. A stable id, never text a person reads. */
  private closeToken(code: number): string {
    const ptr = this.mod._pf_close_token_ptr(code);
    return UTF8.decode(this.mod.HEAPU8.subarray(ptr, ptr + this.mod._pf_close_token_len(code)));
  }

  /** A stream that went quiet moves: once, then again only after datagrams came back since or a
   *  failed move's retry time passed. */
  private watchStall(now: number): void {
    let heard = this.heardAt;
    if (this.carrierKind === "rtc" && this.rtpVideo) {
      // On an RTP track, quiet is its video drawing no frame: other datagrams still come.
      const n = this.rtpVideo.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      if (n !== this.rtpFrames) {
        this.rtpFrames = n;
        this.rtpFramesAt = now;
      }
      heard = this.rtpFramesAt;
      // A track that has drawn nothing yet may still be waiting for its first key frame.
      if (n === 0 && now - heard < RTP_FIRST_MS) return;
    } else if (this.carrierKind !== "wt") {
      return;
    }
    if (this.moving || !heard || now - heard < STALL_MS) return;
    if (heard < this.movedAt && now - this.movedAt < RETRY_MOVE_MS) return;
    void this.move("stall");
  }

  /** Every [`WATCH_MS`], ping the stream's paths alike and move to one clearly faster than the
   *  one it rides. A path that can't be pinged is never moved to or from. */
  private watchPath(now: number): void {
    const kind = this.carrierKind;
    if (this.state.kind !== "streaming" || this.watching || this.moving || this.opts.carrier) return;
    if (kind !== "wt" && kind !== "rtc") return;
    const loaded = this.loadedMs(now);
    const was = this.watchedMs;
    const queued = loaded !== null && was !== null && loaded >= 2 * was && loaded >= was + QUEUE_MS;
    if (now - this.watchedAt < (queued ? WATCH_EARLY_MS : WATCH_MS) || now - this.movedAt < WATCH_MS) return;
    this.watchedAt = now;
    this.watching = true;
    const carrier = this.mod.__pfCarrier;
    // A queue on the path is when WebRTC is worth its setup: timed at once, not on its turn.
    const turn = this.watches++ % WATCH_RTC_EVERY === WATCH_RTC_EVERY - 1;
    const slow = Math.max(was ?? 0, loaded ?? 0) >= WATCH_RTC_ABOVE_MS;
    const webrtc = kind === "wt" && (turn || queued || slow);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((r) => (timer = setTimeout(() => r("late"), this.watchTimeoutMs)));
    void Promise.race([this.measurePaths(kind, webrtc), late])
      .then((m) => {
        if (m === "late") {
          this.report({
            kind: "watch",
            carrier: kind,
            current_ms: null,
            loaded_ms: loaded,
            direct: null,
            direct_ms: null,
            webrtc_ms: null,
            move_to: null,
            probes: [],
          });
          return;
        }
        if (!m || this.mod.__pfCarrier !== carrier || this.state.kind !== "streaming") return;
        const options: { to: MoveTarget; ms: number }[] = [];
        if (m.direct && (kind !== "wt" || m.direct.host !== this.address)) {
          options.push({ to: { kind: "wt", host: m.direct.host }, ms: m.direct.ms });
        }
        if (kind !== "rtc" && m.webrtc !== null) options.push({ to: { kind: "rtc" }, ms: m.webrtc });
        // A path left for being slow is as slow as it was then, whatever its idle ping says.
        for (const o of options) {
          const l = this.left.get(pathKey(o.to));
          if (l && now - l.at < l.forMs) o.ms = Math.max(o.ms, l.ms);
        }
        const best = options.sort((a, b) => a.ms - b.ms)[0];
        // The path the stream rides, as slow as it is under load.
        const cur = m.current === null && loaded === null ? null : Math.max(m.current ?? 0, loaded ?? 0);
        this.watchedMs = cur;
        // A relay through a TCP tunnel can't answer this fast, so off WebRTC such a path is the LAN.
        const lan = kind === "rtc" ? options.find((o) => o.to.kind === "wt" && o.ms <= RTC_FASTER_MS) : undefined;
        const clearly =
          best && cur !== null && best.ms <= cur * (1 - RTC_FASTER) && best.ms <= cur - RTC_FASTER_MS ? best : null;
        const better = lan ?? clearly;
        this.report({
          kind: "watch",
          carrier: kind,
          current_ms: m.current,
          loaded_ms: loaded,
          direct: m.direct?.host ?? null,
          direct_ms: m.direct?.ms ?? null,
          webrtc_ms: kind === "rtc" ? cur : m.webrtc,
          move_to: better?.to.kind ?? null,
          probes: m.probes ?? [],
        });
        if (better) {
          if (cur !== null) {
            const here: MoveTarget = kind === "rtc" ? { kind: "rtc" } : { kind: "wt", host: this.address ?? "" };
            const again = this.left.get(pathKey(here));
            const forMs = again ? Math.min(2 * again.forMs, LEFT_MAX_MS) : LEFT_MS;
            this.left.set(pathKey(here), { ms: cur, at: now, forMs });
          }
          void this.move("better", better.to);
        }
      })
      .finally(() => {
        clearTimeout(timer);
        this.watching = false;
      });
  }

  /** A clock probe stamped `t1` came back at `at`. */
  private onClockEcho(t1: number, at: number): void {
    this.echoes.push({ at, ms: at - t1 });
    while (this.echoes.length && at - this.echoes[0]!.at > LOADED_MS) this.echoes.shift();
  }

  /** The median of the clock probes' round trips over the last [`LOADED_MS`], with enough of
   *  them; `null` otherwise. */
  private loadedMs(now: number): number | null {
    const recent = this.echoes.filter((e) => now - e.at <= LOADED_MS).map((e) => e.ms);
    if (recent.length < LOADED_MIN) return null;
    recent.sort((a, b) => a - b);
    return Math.round(recent[Math.floor(recent.length / 2)]!);
  }

  /** The round trips a watch compares, each the lowest of its pings: the path the stream rides,
   *  the fastest direct one, and WebRTC's (`webrtc`, or riding it). Stubbed by the tests. */
  private async measurePaths(
    kind: "wt" | "rtc",
    webrtc: boolean,
  ): Promise<{
    current: number | null;
    direct: { host: string; ms: number } | null;
    webrtc: number | null;
    probes?: Probe[];
  } | null> {
    const plane = this.carrierPlane;
    const origin = this.origin;
    if (!plane || !origin) return null;
    const ping = (wt: WebTransport) => this.pingPath(wt);
    const hosts = directHosts(this.planeHost ?? "", this.direct, this.address);
    const probes: Probe[] = [];
    // Every direct address that answers its pings, the one the stream rides among them.
    const pinged = new Map<string, number>();
    await raceWebTransport(hosts, plane.port, plane.hash, {
      ping,
      timeoutMs: WATCH_RACE_MS,
      onProbe: (p: Probe) => probes.push(p),
      fastest: true,
      onTimed: (w: Won) => w.rttBy === "ping" && pinged.set(w.host, w.rtt),
    });
    let direct: { host: string; ms: number } | null = null;
    for (const [host, ms] of pinged) if (!direct || ms < direct.ms) direct = { host, ms };
    let current: number | null = null;
    if (kind === "rtc") {
      const c = this.mod.__pfCarrier;
      current = c instanceof RtcCarrier ? await c.pingRtt() : null;
    } else if (this.address) {
      current = pinged.get(this.address) ?? null;
    }
    let rtc: number | null = null;
    if (webrtc && this.plane?.rtc) {
      const probe = this.rtcCarrier(origin, plane.port, plane.hash, NO_FEED, true, false);
      if (probe) rtc = await timeRtcProbe(probe, WATCH_RTC_MS);
    }
    return { current, direct, webrtc: rtc, probes };
  }

  /** The five-second video report, once per stream. */
  private watchVideo(now: number): void {
    if (this.videoSince === null || this.videoStartTold || now - this.videoSince < VIDEO_REPORT_MS) return;
    this.videoStartTold = true;
    this.reportVideo("start", now);
  }

  private reportVideo(phase: "start" | "end", now: number): void {
    const since = this.videoSince ?? now;
    const rtp = this.rtpVideo ? this.rtpLast : null;
    const v = rtp ? null : (this.video?.snapshot?.() ?? null);
    const first = v?.firstPresentedAt ?? null;
    this.report({
      kind: "video",
      phase,
      secs: Math.round((now - since) / 1000),
      carrier: this.carrierKind,
      codec: (CODEC_NAME[v?.codec ?? 0] ?? (rtp ? "rtp" : "none")).toLowerCase().replace(".", ""),
      width: rtp?.width ?? v?.width ?? 0,
      height: rtp?.height ?? v?.height ?? 0,
      backend: rtp ? "rtp" : (v?.backend ?? "none"),
      accel: rtp ? "browser" : (v?.accel ?? "prefer-hardware"),
      received: rtp ? rtp.framesReceived : this.mod._pf_session_frames(),
      not_ready: v?.notReady ?? 0,
      waiting_key: v?.waitingKey ?? 0,
      keys: v?.keys ?? 0,
      submitted: v?.submitted ?? 0,
      decoded: rtp?.decoded ?? v?.decoded ?? 0,
      held: v?.held ?? 0,
      dropped: rtp?.dropped ?? v?.dropped ?? 0,
      presented: rtp ? Math.max(0, rtp.decoded - rtp.dropped) : (v?.presented ?? 0),
      errors: v?.errors ?? 0,
      error: v?.error ?? null,
      first_frame_ms: first === null ? null : Math.round(first - since),
    });
  }

  /** A direct path's pinged round trip: stubbed by the tests. */
  private pingPath(wt: WebTransport): Promise<number | null> {
    return pingWt(wt);
  }

  /** The new connection a move dials: stubbed by the tests. WebRTC asks for its RTP tracks as
   *  a first dial does: the bridge reads their codec from the handover's ack. */
  private openMove(to: MoveTarget, port: number, hash: string, feed: Feed): Carrier | null {
    if (to.kind === "wt") return new WtCarrier(feed, `https://${to.host}:${port}/pf2`, hash);
    return this.origin ? this.rtcCarrier(this.origin, port, hash, feed, false) : null;
  }

  /**
   * Move the running stream to a fresh connection, as the host's handover: the session, its
   * display and its game go on. A lost or quiet stream moves to the fastest direct path, else
   * the host's WebRTC peer, and a lost one keeps looking for [`LOST_MS`]; a watch's move goes
   * to `target`. Each new connection has [`MOVE_OPEN_MS`] to open. `false` when no path
   * answers or the host moved nothing.
   */
  private move(why: MoveWhy, target?: MoveTarget): Promise<boolean> {
    if (this.moving) return this.moving;
    const origin = this.origin;
    const plane = this.carrierPlane;
    const old = this.mod.__pfCarrier;
    const from = this.carrierFeed;
    const fromKind = this.carrierKind;
    if (!origin || !plane || !old || !from || (fromKind !== "wt" && fromKind !== "rtc")) return Promise.resolve(false);
    this.movedAt = performance.now();
    const mod = this.mod;
    const was = fromKind === "wt" ? this.address : null;
    const probes: Probe[] = [];
    const started = performance.now();
    const told = (outcome: "moved" | "no-path" | "not-taken" | "gone", to: MoveTarget | null): boolean => {
      const ms = Math.round(performance.now() - started);
      const host = to?.kind === "wt" ? to.host : null;
      this.report({ kind: "move", why, from_carrier: fromKind, from: was, to_carrier: to?.kind ?? null, to: host, probes, ms, outcome });
      return outcome === "moved";
    };
    type Outcome = "moved" | "no-path" | "not-taken" | "gone";
    // A lost connection's session waits at the host: the move looks until that wait is spent.
    let spent = why !== "lost";
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<null>((r) => {
      if (!spent) graceTimer = setTimeout(() => ((spent = true), r(null)), LOST_MS);
    });
    /** One try onto `to`: its connection opened, within limits, and the host's answer. */
    const attempt = async (to: MoveTarget): Promise<Outcome> => {
      if (this.origin !== origin || mod.__pfCarrier !== old) return "gone";
      const move = new Move(this.feed, {
        begin: () => mod._pf_handover_begin() === 1,
        recv: (bytes) => {
          const p = mod._malloc(bytes.length);
          mod.HEAPU8.set(bytes, p);
          const heard = mod._pf_handover_recv(p, bytes.length);
          mod._free(p);
          return heard;
        },
        adopt: () => mod._pf_handover_adopt(),
        cancel: () => mod._pf_handover_cancel(),
      });
      const next = this.openMove(to, plane.port, plane.hash, move.feed);
      if (!next) return "no-path";
      mod.__pfHandover = next;
      const open = next.open().then(
        () => true,
        () => false,
      );
      // A connection that began opening within the grace gets its full time to open.
      const opened = await within(open, MOVE_OPEN_MS);
      if (!opened) move.fail();
      // Once open, the move's own clock bounds the host's answer; this is the backstop.
      const moved = (await within(move.done, 2 * ASK_MS)) ?? (move.fail(), false);
      if (mod.__pfHandover === next) mod.__pfHandover = undefined;
      if (!moved || this.origin !== origin || mod.__pfCarrier !== old) {
        next.close();
        return moved ? "gone" : "not-taken";
      }
      from.retire(move);
      mod.__pfCarrier = next;
      this.carrierFeed = move.feed;
      this.carrierKind = to.kind;
      this.address = to.kind === "wt" ? to.host : null;
      // The old path's queue is not the new one's.
      this.echoes = [];
      this.watchedMs = null;
      // Onto or off an RTP track: the track's video and audio go up or come down, and the
      // module's bitrate control gives way to the bridge's or takes over again. Off a track,
      // the module's decoder starts again on a key frame.
      const wasRtp = this.rtpVideo !== null;
      this.dropRtpMedia();
      const rtc = next instanceof RtcCarrier ? next : null;
      if (rtc) this.showTracks(rtc);
      const nowRtp = rtc?.rtpVideo === true;
      if (wasRtp !== nowRtp) {
        mod._pf_session_external_video?.(nowRtp ? 1 : 0);
        if (!nowRtp) mod._pf_request_keyframe?.();
      }
      if (rtc?.rtpAudio) {
        this.audio?.close();
        this.audio = null;
      }
      // The host closes the old connection once its control stream ends; this is the backstop.
      setTimeout(() => old.close(), 10_000);
      return "moved";
    };
    const run = async (): Promise<boolean> => {
      if (target) return told(await attempt(target), target);
      // No target: the fastest direct path, else the host's WebRTC peer, raced again while a
      // lost connection's wait lasts, as a phone's new network comes up.
      let last: { outcome: Outcome; to: MoveTarget | null } = { outcome: "no-path", to: null };
      let rtcTried = false;
      do {
        const hosts = directHosts(this.planeHost ?? "", this.direct, this.address);
        const won = await raceWebTransport(hosts, plane.port, plane.hash, {
          onProbe: (p) => probes.push(p),
          ping: (wt) => this.pingPath(wt),
        });
        const to: MoveTarget | null = won ? { kind: "wt", host: won.host } : !rtcTried && this.plane?.rtc ? { kind: "rtc" } : null;
        if (to?.kind === "rtc") rtcTried = true;
        if (to) {
          last = { outcome: await attempt(to), to };
          if (last.outcome === "moved" || last.outcome === "gone") break;
        }
        // Addresses that refuse at once are tried again after a pause, not in a spin.
        if (!spent) await Promise.race([grace, new Promise((r) => setTimeout(r, RETRY_MS))]);
      } while (!spent && this.origin === origin && mod.__pfCarrier === old);
      return told(last.outcome, last.to);
    };
    this.moving = run()
      .catch(() => false)
      .finally(() => {
        clearTimeout(graceTimer);
        this.moving = null;
      });
    return this.moving;
  }
  /** The session's pipes, its wasm state, its dial's budget and a redial still due, torn down
   *  together. Idempotent. The wasm session goes too, so the next dial starts from `Hello`, and
   *  the keyboard lock, so a page left fullscreen gives system keys back. */
  private stopSession(): void {
    this.dialBy = 0;
    this.signing = false;
    clearTimeout(this.redialTimer);
    if (this.videoSince !== null) this.reportVideo("end", performance.now());
    this.videoSince = null;
    this.mod._pf_session_reset?.();
    keyboardLock()?.unlock?.();
    this.mic?.stop();
    this.mic = null;
    this.clipboard?.close();
    this.clipboard = undefined;
    this.virtualPadDetach();
    this.input?.detach();
    this.input = null;
    this.cursor.reset(this.opts.videoCanvas);
    this.inputSize = { width: 0, height: 0 };
    this.audio?.close();
    this.audio = null;
    this.video?.close();
    this.video = null;
    this.dropRtpMedia();
  }

  /** One overlay window from the RTP tracks' stats: what changed since the last one. */
  private async readRtp(): Promise<void> {
    const carrier = this.mod.__pfCarrier;
    if (this.rtpReading || !(carrier instanceof RtcCarrier)) return;
    this.rtpReading = true;
    try {
      const report = await carrier.stats();
      if (!report || this.mod.__pfCarrier !== carrier) return;
      const t = rtpTotals(report);
      const w = rtpWindow(this.rtpLast, t);
      this.rtpLast = t;
      this.mod._pf_hud_rtp?.(
        t.width,
        t.height,
        w.frames,
        w.bytes,
        w.decoded,
        w.dropped,
        w.lost,
        w.decodeUs,
        w.audioMs,
        t.hardware === null ? 0 : t.hardware ? 1 : 2,
      );
      this.quality = QUALITY[this.mod._pf_hud_quality()] ?? "starting";
      this.hud = this.readHud();
    } catch {
      // A closing peer connection has no stats; the next window tries again.
    } finally {
      this.rtpReading = false;
    }
  }

  /** The audio's state while it plays from the RTP track: the `<audio>`'s, counted in 5 ms
   *  frames as the module counts its own. */
  private rtpAudioSnapshot(rtp: RtpTotals | null): AudioSnapshot {
    const el = this.rtpAudio;
    if (!el) return { state: "off", frames: 0, lost: 0, errors: 0, underruns: 0 };
    const frames = Math.floor((rtp?.audioSamples ?? 0) / 240);
    const lost = Math.floor((rtp?.audioConcealed ?? 0) / 240);
    return { state: el.paused ? "suspended" : "playing", frames, lost, errors: 0, underruns: 0 };
  }

  /** Play the carrier's RTP audio track. Its own stream: lip sync would hold the picture back. */
  private playRtpAudio(track: MediaStreamTrack): void {
    const el = this.rtpAudio ?? document.createElement("audio");
    el.autoplay = true;
    el.muted = !this.tunable.audio;
    el.srcObject = new MediaStream([track]);
    if (!el.isConnected) this.opts.videoCanvas.after(el);
    this.rtpAudio = el;
    void el.play().catch(() => {});
  }

  /** Show the carrier's RTP video track over the video canvas. The canvas keeps the pointer: the
   *  `<video>` takes no events. */
  private showRtpVideo(track: MediaStreamTrack): void {
    const el = this.rtpVideo ?? document.createElement("video");
    el.muted = true;
    el.autoplay = true;
    el.playsInline = true;
    el.srcObject = new MediaStream([track]);
    el.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;background:#000;z-index:0";
    if (!el.isConnected) this.opts.videoCanvas.after(el);
    this.rtpVideo = el;
    void el.play().catch(() => {});
  }

  /** The clipboard of a session that just went live, when someone turned it on for this host. A
   *  host that shares none grants none. */
  private openClipboard(origin: string): ClipboardPipe | null {
    const carrier = this.mod.__pfCarrier;
    if (!pf.hosts.all()[origin]?.clipboard || !carrier?.openTransfer || !clipboardUsable()) return null;
    if (!((this.mod._pf_session_host_caps?.() ?? 0) & HOST_CAP_CLIPBOARD)) return null;
    const active = {
      openTransfer: () => {
        const c = this.mod.__pfCarrier;
        return c?.openTransfer ? c.openTransfer() : Promise.reject(new Error("no transfer carrier"));
      },
    } as Carrier;
    return new ClipboardPipe(this.mod, active);
  }

  /** Start signing a waiting challenge or pairing request once per phase transition. */
  private pumpSign(): void {
    if (this.mod._pf_cred_phase() !== CRED.NEEDS_SIGNATURE) {
      this.signing = false;
      return;
    }
    if (this.signing) return;
    if (this.mod._pf_device_sign() !== 0) this.signing = true;
  }

  // --- the frame loop ------------------------------------------------------------------
  private frame(): void {
    if (!this.running) return;
    // Armed first: a throw below costs this frame, not the loop that pumps every later one.
    requestAnimationFrame(() => this.frame());
    // Retry/backstop alongside the control-stream and pairing push sites.
    this.pumpSign();
    this.pumpCredential();
    this.mod._pf_session_pump();
    this.video?.present();
    this.updateSession();
  }

  private pumpCredential(): void {
    if (!this.pairing || this.settled || !this.plane || !this.origin) return;
    const origin = this.origin;
    const phase = this.mod._pf_cred_phase();
    if (phase === CRED.PAIRED) {
      this.settled = true;
      // The long-lived identity `prove` read over the plane the ceremony bound, not the plane's
      // throwaway certificate, which is replaced every twelve days.
      const pin = this.provenPin();
      if (pin) pf.hosts.remember(origin, pin);
      this.set(pin ? { kind: "paired", origin } : { kind: "pair-refused", origin, reason: words.pair_failed() });
    } else if (phase === CRED.FAILED) {
      this.settled = true;
      this.pairing = false;
      this.set({ kind: "pair-refused", origin });
    }
  }

  private updateSession(): void {
    const origin = this.origin;
    if (!origin) return;
    const phase = this.mod._pf_session_phase();
    // `Pending`: the host admitted this device and holds the dial, for an approval or while a
    // profile's desktop starts. The dial is the host's to end from here.
    const pending = phase === SESSION.OFFERED && (this.mod._pf_session_pending?.() ?? 0) > 0;
    if (pending) this.dialBy = 0;
    // A dial the host leaves unanswered ends as a native client's connect does, closed with QUIT
    // so the host drops whatever it began, and a redial asks the budget again. A pairing with its
    // verdict waits on nothing.
    const was = this.state;
    const kind = was.kind;
    const dialling = kind === "connecting" || kind === "starting" || kind === "awaiting-approval" || (kind === "pairing" && !this.settled);
    if (dialling && this.dialBy && phase !== SESSION.LIVE && performance.now() > this.dialBy) {
      this.stopSession();
      this.mod._pf_wt_close?.(this.mod._pf_quit_close_code());
      const redialing = was.kind === "starting" && was.lost;
      if (redialing && this.redialLost()) return;
      return this.set(redialing ? { kind: "error", origin, message: words.ended_lost() } : { kind: "unreachable", origin });
    }
    // A request for access the host holds past its own limit and never answers.
    if (phase === SESSION.OFFERED && this.knockSince) {
      if (performance.now() - this.knockSince > KNOCK_BUDGET_MS) {
        this.knockSince = 0;
        this.stopSession();
        this.mod._pf_wt_close?.();
        this.set({ kind: "pair-refused", origin, reason: words.reject_approval_timeout() });
      }
      return;
    }
    if (pending && !this.pairing) {
      // A redial the host holds still reads as reconnecting.
      if (this.unlocking && this.state.kind === "starting" && !this.state.opening && !this.state.lost) {
        this.set({ kind: "starting", origin, opening: true });
      }
      return;
    }
    // The host sent something this page can't read: nothing after it will be either.
    if (phase === SESSION.FAILED) {
      this.stopSession();
      this.set({ kind: "error", origin, message: words.browser_reply_unreadable(), skew: true });
      this.mod._pf_wt_close?.();
      return;
    }
    if (phase !== SESSION.LIVE) return;
    this.dialBy = 0;
    // A minute from the first live frame fills the redial budget again; later calls keep that time.
    this.redial.streamed(performance.now());
    // The connect the player confirmed is over.
    delete this.streamed?.takeOver;
    // A session went live on a plane the pending keys proved: from here on only they vouch.
    if (this.laterKeys && pf.hosts.pin(origin)?.next) {
      pf.hosts.remember(origin, { keys: this.laterKeys, next: undefined });
    }
    this.laterKeys = undefined;
    this.watchStall(performance.now());
    if (this.knockSince) {
      this.knockSince = 0;
      this.pinApproved(origin);
    }
    const v = this.video?.snapshot();

    // Input from the first live frame: the negotiated size is known by then (`Welcome` set it
    // before the phase turned), and absolute pointer positions are measured against it.
    if (!this.input && this.tunable.captureInput && v?.width) {
      this.inputSize = { width: v.width, height: v.height };
      this.input = new InputPipe(this.mod, this.opts.videoCanvas, {
        streamWidth: v.width,
        streamHeight: v.height,
        pointer: this.tunable.pointer,
        deadzone: this.tunable.deadzone,
        invertScroll: this.tunable.invertScroll,
        rawMouse: this.tunable.rawMouse,
        touchMode: this.tunable.touchMode,
        shortcuts: new Shortcuts(pageShortcuts(this.tunable.shortcuts).bindings.filter((b) => SHORTCUT_ACTIONS.includes(b.action))),
        onShortcut: (action, device) => this.shortcut(action, device),
        onPaste: (source) => this.clipboard?.paste(source) ?? null,
        onKeyboardGesture: (show) => {
          for (const l of this.keyboardGestureListeners) l(show);
        },
        onCycleStats: () => this.cycleStats(),
      });
      this.input.attach();
    }
    if (this.clipboard === undefined) this.clipboard = this.openClipboard(origin);
    // A reconfigure moves the surface absolute positions are measured against, and the pipe has
    // no other way to hear about it.
    if (this.input && v?.width && (v.width !== this.inputSize.width || v.height !== this.inputSize.height)) {
      this.inputSize = { width: v.width, height: v.height };
      this.input.tune({ streamWidth: v.width, streamHeight: v.height });
    }
    this.input?.poll();
    // Keep the virtual controller's 100 ms snapshot keepalive ticking and avoid physical slot clashes.
    if (this.vpadSlot !== null) {
      const clash =
        typeof navigator !== "undefined" &&
        typeof navigator.getGamepads === "function" &&
        Array.from(navigator.getGamepads()).some((g) => g && g.mapping === "standard" && g.index === this.vpadSlot);
      if (clash) {
        const saved = { ...this.vpadState };
        this.virtualPadDetach();
        if (this.virtualPadAttach()) this.virtualPadUpdate(saved);
      } else {
        const s = this.vpadState;
        this.mod._pf_gamepad(this.vpadSlot, s.buttons, s.lsX, s.lsY, s.rsX, s.rsY, s.lt, s.rt);
      }
    }
    // A pad chord in `poll` can end the stream; what follows would report it live again.
    if (!this.video) return;
    if (v?.width) {
      const input = this.input !== null;
      const hostDraws = (this.input?.captured || this.input?.trackpadCursor) ?? false;
      this.cursor.tick(this.mod, this.opts.videoCanvas, input, this.tunable.pointer === "absolute", hostDraws, v.width);
    }
    // Audio from the first live frame too: the channel count is `Welcome`'s.
    if (this.rtpAudio) this.rtpAudio.muted = !this.tunable.audio;
    const carrier = this.mod.__pfCarrier;
    const trackAudio = carrier instanceof RtcCarrier && carrier.rtpAudio;
    if (!this.audio && this.tunable.audio && !trackAudio) {
      const channels = this.mod._pf_session_audio_channels();
      if (channels > 0) {
        this.audio = new AudioPipe(this.mod, channels, this.surroundHead(channels));
        this.audio.attach();
      }
    }

    const now = performance.now();
    this.watchVideo(now);
    this.watchPath(now);
    // A codec fallback names the codec that took over, which only `Welcome` says.
    if (this.fellBackFrom && v?.codec) {
      const from = CODEC_NAME[this.fellBackFrom] ?? "";
      const to = CODEC_NAME[v.codec] ?? "";
      const text = this.refused & CODEC_BIT[this.tunable.codec]
        ? words.browser_codec_fallback_pinned({ from, to })
        : words.browser_codec_fallback({ from, to });
      this.launchNotice = { text, at: now };
      this.fellBackFrom = 0;
    }
    this.readAccess(now);
    // Over an RTP track the browser counts the frames; nothing reaches the module.
    const frames = this.rtpVideo
      ? (this.rtpVideo.getVideoPlaybackQuality?.().totalVideoFrames ?? 0)
      : this.mod._pf_session_frames();
    let second = false;
    if (now - this.lastSecond >= 1000) {
      second = true;
      this.fps = Math.round(((frames - this.lastFrames) * 1000) / (now - this.lastSecond));
      this.lastFrames = frames;
      this.lastSecond = now;
      // Once a second, the stream's round trip under load.
      this.mod._pf_clock_probe?.(now);
      if (this.rtpVideo) {
        // The browser receives and decodes the tracks: the overlay reads its stats.
        void this.readRtp();
      } else {
        // The overlay's window closes on the same second; frames replaced before drawing are skips.
        const dropped = v?.dropped ?? 0;
        this.mod._pf_hud_drain(Math.max(0, dropped - this.lastDropped));
        this.lastDropped = dropped;
        this.quality = QUALITY[this.mod._pf_hud_quality()] ?? "starting";
        this.hud = this.readHud();
      }
    }
    const rtp = this.rtpVideo ? this.rtpLast : null;
    const state: EngineState = {
      kind: "streaming",
      origin,
      stats: {
        width: rtp?.width || (v?.width ?? 0),
        height: rtp?.height || (v?.height ?? 0),
        fps: this.fps,
        accessUnits: frames,
        decoded: rtp ? rtp.decoded : (v?.decoded ?? 0),
        dropped: rtp ? rtp.dropped : (v?.dropped ?? 0),
        quality: this.quality,
        uploadMs: v?.uploadMs ?? 0,
        audio: this.audio?.snapshot() ?? this.rtpAudioSnapshot(rtp),
        backend: this.rtpVideo ? null : (v?.backend ?? null),
        pointerCaptured: this.input?.captured ?? false,
        hud: this.hud,
        statsTier: this.tier,
        ...(this.launchNotice && now - this.launchNotice.at < LAUNCH_NOTICE_MS
          ? { launchNotice: this.launchNotice.text }
          : {}),
        ...this.accessStats(now),
        mic: this.mic?.state ?? (MicPipe.supported() ? "off" : "unsupported"),
      },
    };
    // A screen redraws on what it shows: every frame here would re-render the page 60–240 times
    // a second on the thread that also feeds the decoder. The counters move once a second.
    const s = state.stats;
    const shown = `${s.width}x${s.height}|${s.pointerCaptured}|${s.mic}|${s.launchNotice}|${s.access}|${s.accessNotice}|${s.backend}|${this.tier}`;
    if (second || shown !== this.shown || this.state.kind !== "streaming") {
      this.shown = shown;
      this.set(state);
    } else {
      this.state = state;
    }
  }

  /** The `OpusHead` for the surround the host encodes, or nothing for stereo. */
  private surroundHead(channels: number): Uint8Array | undefined {
    if (channels <= 2 || !this.mod._pf_session_audio_layout) return undefined;
    const p = this.mod._malloc(10);
    try {
      const n = this.mod._pf_session_audio_layout(p);
      if (n < 2) return undefined;
      const bytes = this.mod.HEAPU8.slice(p, p + n);
      return opusHead(channels, bytes[0]!, bytes[1]!, bytes.subarray(2));
    } finally {
      this.mod._free(p);
    }
  }

  /** Take a new access advert. The first is `Welcome`'s: it sets the chip and says nothing. */
  private readAccess(now: number): void {
    const seq = this.mod._pf_session_access_seq?.() ?? 0;
    if (seq === this.access.seq) return;
    const grants = this.mod._pf_session_access_grants?.() ?? 0;
    const secs = this.mod._pf_session_access_secs?.() ?? 0;
    if (this.access.seq) {
      const text = updateNotice(this.access.grants, grants, secs || null);
      if (text) this.accessNotice = { text, at: now };
    }
    this.access = { seq, grants, deadline: secs ? now + secs * 1000 : null };
  }

  private accessStats(now: number): Pick<SessionStats, "access" | "accessNotice"> {
    const { seq, grants, deadline } = this.access;
    const chip = seq ? chipText(grants, deadline === null ? null : (deadline - now) / 1000) : undefined;
    const notice = this.accessNotice && now - this.accessNotice.at < LAUNCH_NOTICE_MS ? this.accessNotice.text : undefined;
    return { ...(chip ? { access: chip } : {}), ...(notice ? { accessNotice: notice } : {}) };
  }
}

/** The emscripten module, loaded once. The dynamic import is what keeps the wasm off a
 *  consumer's critical path: nothing is fetched until the first `Engine.create()`. */
let modulePromise: Promise<PunktfunkModule> | null = null;
const loadModule = (): Promise<PunktfunkModule> => {
  modulePromise ??= import("../wasm/punktfunk-client-web.js").then(
    (m) => (m.default as () => Promise<PunktfunkModule>)(),
  );
  return modulePromise;
};

/** `stringToNewUTF8` mallocs. Every caller frees, because these run on a reconnect loop and a
 *  page that leaks a string per attempt eventually stops connecting. */
function withStr<T>(mod: PunktfunkModule, strings: string[], f: (...args: number[]) => T): T {
  const ptrs = strings.map((s) => mod.stringToNewUTF8(s));
  try {
    return f(...ptrs.flatMap((p, i) => [p, new TextEncoder().encode(strings[i]).length]));
  } finally {
    for (const p of ptrs) mod._free(p);
  }
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `GET /api/v1/webtransport` through the plane's `/mgmt` at `url`, pinned to `hash`, on a session
 *  of its own. `null` when no whole reply came within `PLANE_READ_MS`, the body included. */
async function readPlane(url: string, hash: string): Promise<pf.Plane | null> {
  const tunnel = tunnelFetch(url, hash);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((done) => (timer = setTimeout(() => done(null), PLANE_READ_MS)));
  const read = tunnel("/api/v1/webtransport")
    .then((r) => (r.ok ? (r.json() as Promise<pf.Plane>) : null))
    .catch(() => null);
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
    tunnel.close();
  }
}

/** The Keyboard Lock API, where the browser has it (Chromium). */
const keyboardLock = (): { lock?: () => Promise<void>; unlock?: () => void } | undefined =>
  (navigator as { keyboard?: { lock?: () => Promise<void>; unlock?: () => void } }).keyboard;

