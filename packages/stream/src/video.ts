// Access units in, pixels on the lower canvas out.
//
// The half that was missing: the wasm side has been handing whole access units to
// `__pfOnAccessUnit` since the session pump landed, and nothing was decoding them. This is that,
// and it is deliberately the only file that knows `VideoDecoder` exists.
//
// R3 holds through it. What arrives from Rust is an encoded access unit copied out of the wasm
// heap; what leaves the decoder is a `VideoFrame` that goes straight to the plane and is closed.
// No decoded pixel is ever in wasm memory, which is what keeps the WebGPU swap to one file.

import type { PunktfunkModule } from "./emscripten.ts";
import { tizen } from "./platform.ts";
import { VideoSurface, type VideoPlane } from "./video-surface.ts";
import { VideoSurfaceWebGPU } from "./video-surface-webgpu.ts";

/** Unix ms from `Date.now()`, the clock the engine's receipt stamps come from, so the overlay's
 *  decode and display stages subtract like for like. */
const unixMs = (): number => Date.now();

/** Wire codec ids, as `Welcome` carries them. */
const CODEC_H264 = 1;
const CODEC_HEVC = 2;
const CODEC_AV1 = 4;

/** What the decoder is configured with, per codec: Annex B for the two NAL codecs (no
 *  `description`: the host sends parameter sets with every IDR), low-overhead OBUs for AV1. The
 *  levels are 5.1, enough for 4K at 60. */
const CODEC_STRING: Record<number, string> = {
  [CODEC_H264]: "avc1.42E01F",
  [CODEC_HEVC]: "hev1.1.6.L153.B0",
  [CODEC_AV1]: "av01.0.13M.08",
};

/** The same at 10 bits (HEVC Main 10, AV1 Main 10-bit), which an HDR stream is. */
const CODEC_STRING_10: Record<number, string> = {
  [CODEC_HEVC]: "hev1.2.4.L153.B0",
  [CODEC_AV1]: "av01.0.13M.10",
};

/** The decoder's codec string, or none for a codec this page has no decoder for. */
const codecString = (codec: number, depth: number): string | undefined =>
  (depth > 8 ? CODEC_STRING_10[codec] : undefined) ?? CODEC_STRING[codec];

/** What this browser decodes: `CODEC_*` bits, and whether every one of them past H.264 also
 *  decodes at 10 bits, which is what an HDR stream needs. */
export interface Decodable {
  mask: number;
  tenBit: boolean;
}

/**
 * The codecs this browser decodes in hardware: H.264 always, HEVC and AV1 when
 * `isConfigSupported` says so. Hardware only, because a software HEVC or AV1 decode of a game
 * stream falls behind where H.264 would not.
 *
 * Not AV1 on a Samsung set. Its runtime answers yes to every codec string, 4K AV1 included,
 * and a yes there is a hint rather than a measurement: a software AV1 decode on a TV SoC is
 * the stream falling behind. HEVC stays on offer until the first measured stream says otherwise.
 */
export async function decodableCodecs(): Promise<Decodable> {
  const ok = async (codec: string): Promise<boolean> => {
    try {
      const { supported } = await VideoDecoder.isConfigSupported({
        codec,
        codedWidth: 1920,
        codedHeight: 1080,
        hardwareAcceleration: "prefer-hardware",
      });
      return supported === true;
    } catch {
      // An engine that throws on a codec string it does not know simply does not decode it.
      return false;
    }
  };
  let mask = CODEC_H264;
  let tenBit = true;
  for (const codec of offeredBeyondH264()) {
    if (!(await ok(CODEC_STRING[codec]!))) continue;
    mask |= codec;
    tenBit &&= await ok(CODEC_STRING_10[codec]!);
  }
  return { mask, tenBit: tenBit && mask !== CODEC_H264 };
}

/** The codecs worth asking the engine about, past H.264: a platform gate, not a setting. */
export function offeredBeyondH264(): number[] {
  return tizen() ? [CODEC_HEVC] : [CODEC_HEVC, CODEC_AV1];
}

/** Whether WebGPU gives this page an adapter: the plane HDR needs, not merely the API. A
 *  runtime that has `navigator.gpu` and hands back `null` — a Samsung set — is a no here, and
 *  `createPlane` lands on WebGL2 for the same reason. */
export async function webgpuUsable(): Promise<boolean> {
  try {
    return !!(await navigator.gpu?.requestAdapter());
  } catch {
    return false;
  }
}

/** This browser build converted a PQ frame itself despite being told not to (`PQ_PASSTHROUGH`).
 *  Kept per user agent, so an update is tried again. */
const HDR_REFUSED_KEY = "pf.hdr-refused";

function hdrRefused(): boolean {
  try {
    return localStorage.getItem(HDR_REFUSED_KEY) === navigator.userAgent;
  } catch {
    return false;
  }
}

function refuseHdr(): void {
  try {
    localStorage.setItem(HDR_REFUSED_KEY, navigator.userAgent);
  } catch {
    // Storage blocked: the next stream tries HDR once more and falls back again.
  }
}

/** Can this page show an HDR stream now: a display in high dynamic range, a WebGPU plane — the
 *  only route to one that ships — and a browser not already seen converting PQ itself. */
export function hdrDisplay(backend: "auto" | "webgl2" | "webgpu", gpu: boolean): boolean {
  return (
    backend !== "webgl2" &&
    gpu &&
    !hdrRefused() &&
    typeof matchMedia === "function" &&
    matchMedia("(dynamic-range: high)").matches
  );
}

/**
 * What an HDR decoder is told the picture is: BT.2020's matrix, but BT.709 primaries and the sRGB
 * transfer. The browser then converts YCbCr to RGB and nothing else, and the plane receives the
 * PQ signal as sent, which `fs_pq` decodes. Left to itself, each engine ran PQ through an SDR
 * conversion, and the picture came out grey. The range is `Welcome`'s, set per configure.
 */
const PQ_PASSTHROUGH: VideoColorSpaceInit = {
  primaries: "bt709",
  transfer: "iec61966-2-1",
  // In the WebCodecs registry, not yet in TypeScript's DOM types.
  matrix: "bt2020-ncl" as VideoMatrixCoefficients,
};

export interface VideoStats {
  /** The wire codec `Welcome` named (`CODEC_*`); `0` before it. */
  codec: number;
  /** Access units that came while no decoder was configured, and so went nowhere. */
  notReady: number;
  /** Deltas refused because the decoder had no key frame yet. */
  waitingKey: number;
  /** Key frames handed to the decoder. */
  keys: number;
  /** Access units handed to the decoder. */
  submitted: number;
  /** Frames the decoder produced. A gap against `submitted` is loss or a decoder still filling. */
  decoded: number;
  /** Frames dropped rather than presented because a newer one had already arrived. */
  dropped: number;
  errors: number;
  /** The name of the last error, such as `EncodingError`; `null` before one. */
  error: string | null;
  /** Frames withheld after a loss until the stream re-anchored. */
  held: number;
  /** Frames drawn on the plane. */
  presented: number;
  /** When the first frame was drawn, on `performance.now()`'s clock; `null` before. */
  firstPresentedAt: number | null;
  /** The decoder's acceleration. */
  accel: HardwareAcceleration;
  /** Average milliseconds in the plane's `present`. */
  uploadMs: number;
  width: number;
  height: number;
  backend: "webgpu" | "webgl2" | null;
}

/** The order a decoder is tried in. One that fails before its first frame moves to the next:
 *  `isConfigSupported` can say yes to a configuration `configure` then refuses. */
const ACCELERATIONS: HardwareAcceleration[] = ["prefer-hardware", "no-preference", "prefer-software"];

/** What `_pf_video_decoder` is told once a decoder works: `1` hardware, `2` software, `0` the
 *  browser's own pick, which it does not reveal. */
const DECODER_KIND: Record<HardwareAcceleration, number> = { "prefer-hardware": 1, "no-preference": 0, "prefer-software": 2 };

/** The least time between two decoder rebuilds, and between two tries at a plane. */
const REBUILD_GAP_MS = 500;

/** Retries of a plane that could not be made, spaced `REBUILD_GAP_MS`: about 4 s for a GPU to come
 *  back before the stream ends. */
const PLANE_RETRIES = 8;

/** The backend each canvas was given a plane on. A canvas keeps that kind of context for life. */
const held = new WeakMap<HTMLCanvasElement, "webgpu" | "webgl2">();

/** The backend a plane on `canvas` will have: the one it already holds, else the preference. */
export function planeBackend(canvas: HTMLCanvasElement, prefer: "auto" | "webgl2" | "webgpu"): "auto" | "webgl2" | "webgpu" {
  return held.get(canvas) ?? prefer;
}

/**
 * Which plane to draw on.
 *
 * WebGPU when the engine has it, because it is the only shipped HDR route; WebGL2 otherwise.
 * Both satisfy the same seam, so this choice is invisible above. A canvas keeps the first kind of
 * context it handed out, so a plane picked mid-visit applies after a reload, and until then the
 * one the canvas has draws instead of nothing.
 */
export async function createPlane(
  canvas: HTMLCanvasElement,
  prefer: "auto" | "webgl2" | "webgpu" = "auto",
  /** The plane's GPU state is gone and a new plane can be made in its place. */
  onLost?: () => void,
): Promise<{ plane: VideoPlane; backend: "webgpu" | "webgl2" }> {
  const webgpu = async () => {
    const plane = await VideoSurfaceWebGPU.create(canvas, onLost);
    held.set(canvas, "webgpu");
    return { plane, backend: "webgpu" as const };
  };
  const webgl2 = () => {
    const plane = new VideoSurface(canvas, onLost);
    held.set(canvas, "webgl2");
    return { plane, backend: "webgl2" as const };
  };
  if (prefer === "webgl2") {
    try {
      return webgl2();
    } catch {
      return webgpu();
    }
  }
  try {
    return await webgpu();
  } catch {
    // The normal path on an engine without WebGPU, not a failure worth a dialog.
    return webgl2();
  }
}

/**
 * The decoder, bound to one module and one plane.
 *
 * Configured from the `Welcome` the host sent rather than from the bitstream, and re-configured
 * if the host changes mode mid-session. `close()` releases both.
 */
export class VideoPipe {
  private decoder: VideoDecoder | null = null;
  private plane: VideoPlane | null = null;
  private backend: "webgpu" | "webgl2" | null = null;
  private pending: VideoFrame | null = null;
  /** Each submitted access unit's wire flags and key bit, by timestamp, until its frame is out. */
  private meta = new Map<number, { flags: number; key: boolean }>();
  /** A fresh decoder takes a key frame first; deltas before one are refused. */
  private needKey = true;
  /** This decoder has asked the host for that key frame. */
  private askedKey = false;
  private closed = false;
  /** `Welcome`'s bit depth, HDR and range, for the decoder string, the plane and `PQ_PASSTHROUGH`. */
  private depth = 8;
  private hdr = false;
  private fullRange = false;
  /** The first frame of an HDR configure has been checked for `PQ_PASSTHROUGH`. */
  private hdrChecked = false;
  /** Where in `ACCELERATIONS` this stream's decoder is. */
  private accel: HardwareAcceleration = "prefer-hardware";
  /** The decoder has produced a frame, so its acceleration works here. */
  private stuck = false;
  private rebuilding = false;
  private lastRebuildMs = -Infinity;
  /** A plane is being made: a second `configure` stores its numbers and leaves it to that call. */
  private planing = false;
  /** The GPU went away while `planing`: the plane being made is on a dead device. */
  private lostWhilePlaning = false;
  /** Planes that failed in a row since one last worked. */
  private planeRetries = 0;
  /** When `pending` left the decoder, for the overlay's display stage. */
  private pendingDecodedMs = 0;
  private stats: VideoStats = {
    codec: 0,
    notReady: 0,
    waitingKey: 0,
    keys: 0,
    submitted: 0,
    decoded: 0,
    dropped: 0,
    errors: 0,
    error: null,
    held: 0,
    presented: 0,
    firstPresentedAt: null,
    accel: "prefer-hardware",
    uploadMs: 0,
    width: 0,
    height: 0,
    backend: null,
  };

  constructor(
    private readonly mod: PunktfunkModule,
    private readonly canvas: HTMLCanvasElement,
    private readonly prefer: "auto" | "webgl2" | "webgpu" = "auto",
    /** The browser converted an HDR frame itself: this stream cannot be shown right. */
    private readonly onHdrRefused?: () => void,
    /** The `CODEC_*` bits this browser cannot show: the stream's codec when no decoder takes it,
     *  every codec when no plane can be made. */
    private readonly onUndecodable?: (codecs: number) => void,
  ) {}

  /** Install the callbacks the glue calls. Idempotent, so a reconnect can call it again. */
  attach(): void {
    this.mod.__pfOnVideoConfig = (codec, width, height, depth, hdr, fullRange) => {
      this.depth = depth;
      this.hdr = hdr;
      this.fullRange = fullRange;
      // A new configuration from the host starts at hardware again; only a rebuild moves down.
      this.accel = "prefer-hardware";
      void this.configure(codec, width, height);
    };
    this.mod.__pfOnAccessUnit = (data, ptsUs, key, flags) => this.submit(data, ptsUs, key, flags);
  }

  /**
   * Make the plane if there is none, then a decoder for the stream as `stats` and the `Welcome`
   * fields now describe it. A call while a plane is being made only stores its numbers: the call
   * making the plane builds for them. A plane that cannot be made is counted and tried again.
   * A codec this page has no decoder for ends the stream.
   */
  private async configure(codec: number, width: number, height: number): Promise<void> {
    this.stats.codec = codec;
    this.stats.width = width;
    this.stats.height = height;
    if (codecString(codec, this.depth) === undefined) return this.onUndecodable?.(codec);
    if (this.planing) return;
    if (!this.plane) {
      this.planing = true;
      this.lostWhilePlaning = false;
      let made: Awaited<ReturnType<typeof createPlane>>;
      try {
        made = await createPlane(this.canvas, this.prefer, () => this.replane());
      } catch (e) {
        this.failed(e);
        console.error("punktfunk: video plane", e);
        void this.retryPlane();
        return;
      } finally {
        this.planing = false;
      }
      // Closed while the plane was made: it would outlive the pipe.
      if (this.closed) return made.plane.destroy();
      if (this.lostWhilePlaning) {
        made.plane.destroy();
        this.stats.errors++;
        return void this.retryPlane();
      }
      this.plane = made.plane;
      this.backend = made.backend;
      this.stats.backend = made.backend;
      this.planeRetries = 0;
    }
    this.plane.configure(this.stats.width, this.stats.height);
    this.plane.setDynamicRange(this.hdr ? "high" : "standard");

    this.closeDecoder();
    this.meta.clear();
    this.needKey = true;
    this.askedKey = false;
    this.stuck = false;
    const fail = (e: unknown) => {
      this.failed(e);
      console.error("punktfunk: decoder", e);
      void this.rebuild();
    };
    const decoder = new VideoDecoder({ output: (frame) => this.onFrame(frame), error: fail });
    // A configuration the engine rejects outright throws here rather than calling `error`.
    this.stats.accel = this.accel;
    try {
      decoder.configure(this.config(this.accel));
    } catch (e) {
      fail(e);
    }
    this.hdrChecked = false;
    this.decoder = decoder;
  }

  /** The plane's GPU state is gone: a new plane for the last `Welcome`, and a new decoder, which
   *  waits for a key frame. */
  private replane(): void {
    if (this.closed) return;
    // A device lost while its plane is being made: that plane is dropped once it arrives.
    if (!this.plane) return void (this.lostWhilePlaning ||= this.planing);
    this.plane.destroy();
    this.plane = null;
    void this.configure(this.stats.codec, this.stats.width, this.stats.height);
  }

  /** Another try at the plane after a gap. A GPU that is still gone after `PLANE_RETRIES` tries
   *  ends the stream, as a codec nothing decodes does: the canvas cannot show a picture. */
  private async retryPlane(): Promise<void> {
    if (this.closed || this.plane) return;
    if (++this.planeRetries > PLANE_RETRIES) return this.onUndecodable?.(CODEC_H264 | CODEC_HEVC | CODEC_AV1);
    await new Promise((r) => setTimeout(r, REBUILD_GAP_MS));
    if (this.closed || this.plane || this.planing) return;
    void this.configure(this.stats.codec, this.stats.width, this.stats.height);
  }

  /** The decoder's configuration for the stream `Welcome` last described. No `description`: the
   *  host sends parameter sets inline with every key frame, which lets a browser join mid-stream. */
  private config(hardwareAcceleration: HardwareAcceleration): VideoDecoderConfig {
    return {
      codec: codecString(this.stats.codec, this.depth) ?? "",
      codedWidth: this.stats.width,
      codedHeight: this.stats.height,
      optimizeForLatency: true,
      hardwareAcceleration,
      ...(this.hdr ? { colorSpace: { ...PQ_PASSTHROUGH, fullRange: this.fullRange } } : {}),
    };
  }

  private failed(e: unknown): void {
    this.stats.errors++;
    const name = (e as { name?: unknown } | null)?.name;
    this.stats.error = typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "Error";
  }

  /** A decoder that errored closed itself, and closing it again throws. */
  private closeDecoder(): void {
    if (this.decoder?.state !== "closed") this.decoder?.close();
    this.decoder = null;
  }

  // Called from inside `pf_session_pump`, which holds the session while it hands each access unit
  // over: a call back into the session from here aborts the module, so it goes on a microtask.
  private submit(data: Uint8Array, ptsUs: number, key: boolean, flags: number): void {
    const decoder = this.decoder;
    if (!decoder || decoder.state !== "configured") {
      this.stats.notReady++;
      return;
    }
    // WebCodecs requires the first chunk after a configure to be a key frame, and a delta before
    // one is a hard error rather than a dropped frame. The wire carries no such bit, so
    // `is_keyframe` in `session.rs` reads it out of the bitstream; this is the other half of that.
    if (this.needKey && !key) {
      this.stats.waitingKey++;
      // A delta first: the key frame went by before this decoder was up, and the host sends the
      // next one only when asked.
      if (!this.askedKey) {
        this.askedKey = true;
        queueMicrotask(() => this.mod._pf_request_keyframe());
      }
      return;
    }
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: key ? "key" : "delta",
          timestamp: ptsUs,
          data,
        }),
      );
      this.needKey = false;
      this.stats.submitted++;
      if (key) this.stats.keys++;
      this.meta.set(ptsUs, { flags, key });
      // Frames the decoder dropped never come back to claim their entry.
      if (this.meta.size > 256) this.meta.delete(this.meta.keys().next().value as number);
    } catch (e) {
      this.failed(e);
      console.error("punktfunk: decode", e);
      queueMicrotask(() => this.mod._pf_gate_no_output());
    }
  }

  // A decoder that errored is closed for good. Build a fresh one and resume on the next IDR; the
  // gate holds the last picture meanwhile. One that never produced a frame failed its
  // acceleration, so the next starts past it in `ACCELERATIONS`. One rebuild per `REBUILD_GAP_MS`.
  private async rebuild(): Promise<void> {
    if (this.rebuilding || !this.plane) return;
    this.rebuilding = true;
    const wait = this.lastRebuildMs + REBUILD_GAP_MS - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const accel = await this.acceleration(ACCELERATIONS.indexOf(this.accel) + (this.stuck ? 0 : 1));
    this.rebuilding = false;
    // Closed meanwhile, or a reconfigure already built a working decoder.
    if (!this.plane || this.decoder?.state === "configured") return;
    this.lastRebuildMs = performance.now();
    if (!accel) return this.onUndecodable?.(this.stats.codec);
    this.accel = accel;
    void this.configure(this.stats.codec, this.stats.width, this.stats.height);
    this.mod._pf_request_keyframe();
    this.askedKey = true;
  }

  /** The first of `ACCELERATIONS` from index `from` on that the browser says it takes for this
   *  stream, or null when none is left. */
  private async acceleration(from: number): Promise<HardwareAcceleration | null> {
    for (const accel of ACCELERATIONS.slice(from)) {
      try {
        if ((await VideoDecoder.isConfigSupported(this.config(accel))).supported) return accel;
      } catch {
        // A configuration the engine throws on is one it does not decode.
      }
    }
    return null;
  }

  // Keep only the newest frame. The decoder can outrun the display, and holding several open
  // stalls it — WebCodecs bounds how many may be outstanding — so an older frame is closed rather
  // than queued. Presenting happens on the page's own rAF, which is where pacing belongs.
  private onFrame(frame: VideoFrame): void {
    this.stats.decoded++;
    // The first frame proves the acceleration: the overlay names it, and a later error keeps it.
    if (!this.stuck) {
      this.stuck = true;
      this.mod._pf_video_decoder?.(DECODER_KIND[this.accel]);
    }
    // An engine that ignores the override hands over light it has already converted, which no
    // shader here can undo. Said once; the engine streams SDR instead.
    if (this.hdr && !this.hdrChecked) {
      this.hdrChecked = true;
      if (frame.colorSpace.transfer !== PQ_PASSTHROUGH.transfer) {
        refuseHdr();
        this.onHdrRefused?.();
      }
    }
    const at = unixMs();
    this.mod._pf_hud_decoded(frame.timestamp, at);
    const meta = this.meta.get(frame.timestamp);
    this.meta.delete(frame.timestamp);
    // After a loss the decoder conceals, and a concealed picture is the gray smear: hold the last
    // good one until the stream re-anchors (`ReanchorGate`, shared with the native clients).
    if (!this.mod._pf_gate_decoded(meta?.flags ?? 0, meta?.key ? 1 : 0)) {
      frame.close();
      this.stats.held++;
      return;
    }
    if (this.pending) {
      this.pending.close();
      this.stats.dropped++;
    }
    this.pending = frame;
    this.pendingDecodedMs = at;
  }

  /** Draw whatever the decoder has produced. Called once per `requestAnimationFrame`. */
  present(): void {
    const frame = this.pending;
    if (!frame || !this.plane) return;
    this.pending = null;
    try {
      this.plane.present(frame);
      this.stats.presented++;
      this.stats.firstPresentedAt ??= performance.now();
      this.mod._pf_hud_presented(frame.timestamp, this.pendingDecodedMs, unixMs());
    } catch (e) {
      this.failed(e);
      console.error("punktfunk: video present", e);
    } finally {
      // The plane borrows the frame for the call and no longer: closing here is what keeps the
      // decoder from stalling on outstanding frames.
      frame.close();
    }
  }

  snapshot(): VideoStats {
    const upload = this.plane?.takeUploadStats();
    if (upload?.frames) this.stats.uploadMs = upload.perFrameMs;
    return { ...this.stats };
  }

  setDynamicRange(mode: "standard" | "high"): void {
    this.plane?.setDynamicRange(mode);
  }

  close(): void {
    this.closed = true;
    this.pending?.close();
    this.pending = null;
    this.closeDecoder();
    this.plane?.destroy();
    this.plane = null;
    delete this.mod.__pfOnVideoConfig;
    delete this.mod.__pfOnAccessUnit;
  }
}

/** Can this engine decode what a punktfunk host sends? Checked before dialling, so an engine
 *  without WebCodecs says so rather than connecting and showing black. */
export function decodeSupported(): boolean {
  return typeof VideoDecoder !== "undefined";
}

export { CODEC_AV1, CODEC_H264, CODEC_HEVC };
