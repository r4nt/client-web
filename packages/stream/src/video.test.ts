// The decoder's recovery, against a stand-in WebCodecs that acts like a browser told what it
// decodes: `configure` refuses the rest after the fact, `isConfigSupported` may claim more than
// `configure` takes, and `close()` on a closed codec throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { PunktfunkModule } from "./emscripten.ts";

interface Browser {
  /** What `configure` takes. */
  decodes: (accel: HardwareAcceleration) => boolean;
  /** What `isConfigSupported` says yes to: `decodes`, unless it lies. */
  claims?: (accel: HardwareAcceleration) => boolean;
  /** What `configure` throws on rather than calling `error`. */
  throws?: (accel: HardwareAcceleration) => boolean;
}
let browser: Browser = { decodes: () => true };
let decoders: FakeDecoder[] = [];
/** Every acceleration `isConfigSupported` was asked about, in order. */
let probed: HardwareAcceleration[] = [];

class FakeDecoder {
  state: CodecState = "unconfigured";
  config: VideoDecoderConfig | null = null;
  private readonly init: VideoDecoderInit;
  constructor(init: VideoDecoderInit) {
    this.init = init;
    decoders.push(this);
  }
  static async isConfigSupported(config: VideoDecoderConfig) {
    const accel = config.hardwareAcceleration ?? "no-preference";
    probed.push(accel);
    return { supported: (browser.claims ?? browser.decodes)(accel), config };
  }
  configure(config: VideoDecoderConfig) {
    const accel = config.hardwareAcceleration ?? "no-preference";
    if (browser.throws?.(accel)) throw new TypeError("Unsupported codec.");
    this.config = config;
    this.state = "configured";
    if (browser.decodes(accel)) return;
    this.state = "closed";
    setTimeout(() => this.init.error(new DOMException("Unsupported configuration.", "OperationError")), 0);
  }
  close() {
    if (this.state === "closed") throw new DOMException("Cannot call 'close' on a closed codec.", "InvalidStateError");
    this.state = "closed";
  }
  decode(_chunk: EncodedVideoChunk) {}
  /** A decoded frame out. */
  emit() {
    this.init.output({ timestamp: 0, close() {} } as unknown as VideoFrame);
  }
  /** A working decoder fails, as one does when the GPU goes away. */
  fail() {
    this.state = "closed";
    this.init.error(new DOMException("Decoding error.", "EncodingError"));
  }
}
globalThis.VideoDecoder = FakeDecoder as unknown as typeof VideoDecoder;
globalThis.EncodedVideoChunk ??= class {
  constructor(readonly init: EncodedVideoChunkInit) {}
} as unknown as typeof EncodedVideoChunk;
const { VideoPipe } = await import("./video.ts");

/** A pipe told the stream is H.264 at 1080p. Without a `canvas` it has a stand-in plane, since a
 *  real one needs a GPU; with one it makes its own plane on the canvas. */
function stream(canvas?: HTMLCanvasElement) {
  decoders = [];
  probed = [];
  const asked: string[] = [];
  const refused: number[] = [];
  const kinds: number[] = [];
  const mod = {
    _pf_request_keyframe: () => asked.push("keyframe"),
    _pf_hud_decoded: () => {},
    _pf_gate_decoded: () => 1,
    _pf_video_decoder: (accel: number) => kinds.push(accel),
  } as unknown as PunktfunkModule;
  const pipe = new VideoPipe(mod, canvas ?? ({} as HTMLCanvasElement), "auto", undefined, (codec) => refused.push(codec));
  if (!canvas) {
    const plane = { configure() {}, setDynamicRange() {}, destroy() {}, takeUploadStats: () => ({ frames: 0 }) };
    Object.assign(pipe, { plane });
  }
  pipe.attach();
  mod.__pfOnVideoConfig!(1, 1920, 1080, 8, false, false);
  return { pipe, mod, asked, refused, kinds };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
/** Wait for `done`: each rebuild after the first waits out the half-second throttle. */
const until = async (done: () => boolean, ms = 3000) => {
  for (let t = 0; t < ms && !done(); t += 20) await settle();
};

test("a browser without a hardware decoder streams on the one it has", async () => {
  browser = { decodes: (accel) => accel !== "prefer-hardware" };
  const { pipe, asked, refused } = stream();
  await settle();
  assert.equal(decoders.length, 2);
  assert.equal(decoders[1]!.config!.hardwareAcceleration, "no-preference");
  assert.equal(decoders[1]!.state, "configured");
  assert.deepEqual(asked, ["keyframe"], "the fresh decoder resumes on an IDR");
  assert.deepEqual(refused, []);
  pipe.close();
  assert.equal(decoders[1]!.state, "closed");
});

test("a stream the browser cannot decode ends, and the pipe still closes", async () => {
  browser = { decodes: () => false };
  const { pipe, asked, refused } = stream();
  await settle();
  assert.equal(decoders.length, 1, "no decoder is built for a configuration the browser refuses");
  assert.deepEqual(refused, [1], "the pipe names the codec it could not decode");
  assert.deepEqual(asked, []);
  assert.doesNotThrow(() => pipe.close());
});

test("a codec the page has no decoder for ends the stream without a decoder", async () => {
  browser = { decodes: () => true };
  const { pipe, mod, refused } = stream();
  await settle();
  mod.__pfOnVideoConfig!(8, 1920, 1080, 8, false, false);
  await settle();
  assert.deepEqual(refused, [8], "the pipe names the codec");
  assert.equal(decoders.length, 1, "no decoder is built for it");
  pipe.close();
});

test("a browser that claims what it then refuses moves down to software, then gives up", async () => {
  browser = { decodes: () => false, claims: () => true };
  const { pipe, refused } = stream();
  await until(() => refused.length > 0);
  assert.deepEqual(
    decoders.map((d) => d.config!.hardwareAcceleration),
    ["prefer-hardware", "no-preference", "prefer-software"],
  );
  assert.deepEqual(probed, ["no-preference", "prefer-software"], "hardware is never asked about again");
  assert.deepEqual(refused, [1]);
  pipe.close();
});

test("a configure that throws reaches the rebuild like one that errors", async () => {
  browser = { decodes: () => true, throws: (accel) => accel === "prefer-hardware" };
  const { pipe, asked, refused } = stream();
  await until(() => decoders.length === 2);
  assert.equal(decoders[1]!.config!.hardwareAcceleration, "no-preference");
  assert.equal(decoders[1]!.state, "configured");
  assert.equal(pipe.snapshot().errors, 1);
  assert.deepEqual(asked, ["keyframe"]);
  assert.deepEqual(refused, []);
  pipe.close();
});

test("the first frame tells the overlay how it decodes, and a later error keeps that", async () => {
  browser = { decodes: () => true };
  const { pipe, kinds } = stream();
  decoders[0]!.emit();
  decoders[0]!.emit();
  assert.deepEqual(kinds, [1], "hardware, said once");
  decoders[0]!.fail();
  await until(() => decoders.length === 2);
  assert.equal(decoders[1]!.config!.hardwareAcceleration, "prefer-hardware", "a decoder that worked keeps its acceleration");
  pipe.close();
});

/** A WebGPU device that loses and destroys as a real one does. */
class FakeDevice {
  destroyed = false;
  private end!: (info: { reason: string }) => void;
  lost = new Promise<{ reason: string }>((r) => (this.end = r));
  createShaderModule() {
    return {};
  }
  createSampler() {
    return {};
  }
  destroy() {
    this.destroyed = true;
    this.end({ reason: "destroyed" });
  }
  /** The GPU goes away under the page. */
  lose() {
    this.end({ reason: "unknown" });
  }
}

/** Run `run` on a page whose `requestAdapter` answers null `gpu.failing` times, then hands out
 *  devices. The canvas is a WebGPU one: `getContext("webgl2")` is null on it, as on a real one. */
const gpu = { failing: 0, lostOnArrival: 0, devices: [] as FakeDevice[] };
async function onGpu(run: (canvas: HTMLCanvasElement) => Promise<void>) {
  gpu.failing = 0;
  gpu.lostOnArrival = 0;
  gpu.devices = [];
  Object.defineProperty(navigator, "gpu", {
    configurable: true,
    value: {
      requestAdapter: async () =>
        gpu.failing-- > 0
          ? null
          : {
              requestDevice: async () => {
                const device = new FakeDevice();
                gpu.devices.push(device);
                if (gpu.lostOnArrival-- > 0) device.lose();
                return device;
              },
            },
      getPreferredCanvasFormat: () => "bgra8unorm",
    },
  });
  const canvas = {
    width: 0,
    height: 0,
    style: { setProperty() {} },
    getContext: (kind: string) => (kind === "webgpu" ? { configure() {}, unconfigure() {} } : null),
  } as unknown as HTMLCanvasElement;
  try {
    await run(canvas);
  } finally {
    delete (navigator as { gpu?: unknown }).gpu;
  }
}

test("a plane lost to the GPU is made again", async () => {
  browser = { decodes: () => true };
  await onGpu(async (canvas) => {
    const { pipe, refused } = stream(canvas);
    await until(() => decoders.length === 1);
    assert.equal(gpu.devices.length, 1);
    // The GPU is gone for two requests, as after a driver reset.
    gpu.failing = 2;
    gpu.devices[0]!.lose();
    await until(() => decoders.length === 2);
    assert.equal(gpu.devices.length, 2, "a second plane");
    assert.ok(gpu.devices[0]!.destroyed, "the lost plane's device is let go");
    assert.equal(decoders[1]!.state, "configured", "and a decoder on it");
    assert.equal(pipe.snapshot().errors, 2, "each refused plane is counted");
    assert.deepEqual(refused, []);
    pipe.close();
  });
});

test("a plane whose device is lost as it arrives is made again", async () => {
  browser = { decodes: () => true };
  await onGpu(async (canvas) => {
    const { pipe, refused } = stream(canvas);
    await until(() => decoders.length === 1);
    gpu.lostOnArrival = 1;
    gpu.devices[0]!.lose();
    await until(() => gpu.devices.length === 3);
    await until(() => decoders.length === 2);
    assert.ok(gpu.devices[1]!.destroyed, "the plane on the dead device is let go");
    assert.equal(decoders[1]!.state, "configured", "a decoder on the third plane");
    assert.deepEqual(refused, []);
    pipe.close();
  });
});

test("a plane that does not come back ends the stream", async () => {
  browser = { decodes: () => true };
  await onGpu(async (canvas) => {
    const { pipe, refused } = stream(canvas);
    await until(() => decoders.length === 1);
    gpu.failing = Infinity;
    gpu.devices[0]!.lose();
    await until(() => refused.length > 0, 6000);
    assert.deepEqual(refused, [7], "no codec is left to try");
    assert.equal(pipe.snapshot().errors, 9, "the first try and eight retries");
    assert.doesNotThrow(() => pipe.close());
  });
});

test("two Welcomes while the plane is made build one plane", async () => {
  browser = { decodes: () => true };
  await onGpu(async (canvas) => {
    const { pipe, mod } = stream(canvas);
    mod.__pfOnVideoConfig!(1, 1280, 720, 8, false, false);
    await until(() => decoders.length > 0);
    await settle();
    assert.equal(gpu.devices.length, 1);
    assert.equal(decoders.length, 1);
    assert.equal(decoders[0]!.config!.codedWidth, 1280, "built for the newer Welcome");
    pipe.close();
  });
});

test("the pipe counts where a stream's frames stop: before a decoder, before a key, or drawn", async () => {
  browser = { decodes: () => true };
  decoders = [];
  const mod = {
    _pf_request_keyframe: () => {},
    _pf_hud_decoded: () => {},
    _pf_hud_presented: () => {},
    _pf_gate_decoded: () => 1,
    _pf_video_decoder: () => {},
  } as unknown as PunktfunkModule;
  const pipe = new VideoPipe(mod, {} as HTMLCanvasElement);
  const plane = { configure() {}, setDynamicRange() {}, destroy() {}, present() {}, takeUploadStats: () => ({ frames: 0 }) };
  Object.assign(pipe, { plane, backend: "webgl2" });
  pipe.attach();
  const au = (key: boolean) => mod.__pfOnAccessUnit!(new Uint8Array([0]), 0, key, 0);
  au(true); // before `Welcome` configured a decoder
  mod.__pfOnVideoConfig!(2, 886, 1972, 8, false, false);
  au(false); // a delta before the first key
  au(true);
  au(false);
  decoders[0]!.emit();
  pipe.present();
  const s = pipe.snapshot();
  assert.deepEqual(
    { notReady: s.notReady, waitingKey: s.waitingKey, keys: s.keys, submitted: s.submitted, decoded: s.decoded, presented: s.presented },
    { notReady: 1, waitingKey: 1, keys: 1, submitted: 2, decoded: 1, presented: 1 },
  );
  assert.equal(s.accel, "prefer-hardware");
  assert.equal(typeof s.firstPresentedAt, "number");
  decoders[0]!.fail();
  assert.equal(pipe.snapshot().error, "EncodingError", "the last error, by its name");
  pipe.close();
});
