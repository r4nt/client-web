// Virtual on-screen controller types, WASM bridge, touch-trackpad gesture engine, and
// soft-keyboard helpers.
//
// Layout geometry, tweak clamping, D-pad sectors, stick deflection and trigger pull live in
// `pf-client-core::virtual_pad` (compiled into wasm) so web and mobile clients share one exact
// implementation and one `PadConfig` JSON schema.

import type { PunktfunkModule } from "./emscripten.ts";

/** Fixed dimensions and tuning matching `pf_client_core::virtual_pad` (logical CSS px before scale). */
export const PAD_CONSTANTS = {
  scaleMin: 0.6,
  scaleMax: 1.6,
  opacityMin: 0.15,
  opacityMax: 1.0,
  tweakScaleMin: 0.5,
  tweakScaleMax: 2.0,
  stickRadius: 60,
  stickKnobRadius: 26,
  hitSlop: 1.3,
  stickDead: 6,
  dpadDead: 14,
  narrow: 720,
} as const;

export const PAD_LAYOUTS = ["full", "sticks", "dpad"] as const;
export type PadLayoutPreset = (typeof PAD_LAYOUTS)[number];

/** Touch input modes supported on touchscreens (`direct` forwards raw touches; `trackpad` drives
 *  a relative mouse cursor with mobile gestures). */
export const TOUCH_MODES = ["direct", "trackpad"] as const;
export type TouchMode = (typeof TOUCH_MODES)[number];

export interface PadRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PadDisc {
  label: string;
  glyph: string;
  bit: number;
  cx: number;
  cy: number;
  r: number;
}

export type PadControlKind =
  | { type: "buttons"; discs: PadDisc[] }
  | { type: "dpad" }
  | { type: "stick"; axis_x: number; axis_y: number }
  | { type: "trigger"; axis: number }
  | { type: "ring" };

export interface PadControl {
  id: string;
  label: string;
  rect: PadRect;
  kind: PadControlKind;
  sc: number;
  hidden: boolean;
}

/** Per-control layout override, matching `pf_client_core::overlay_actions::PadTweak`. */
export interface PadTweak {
  x?: number;
  y?: number;
  scale?: number;
  hidden?: boolean;
}

/** Persisted virtual controller configuration, schema-identical to mobile `PadConfig`. */
export interface PadConfig {
  layout: PadLayoutPreset;
  opacity: number;
  scale: number;
  controls: Record<string, PadTweak>;
  controls_narrow: Record<string, PadTweak>;
}

export const DEFAULT_PAD_CONFIG: PadConfig = {
  layout: "full",
  opacity: 0.45,
  scale: 1.0,
  controls: {},
  controls_narrow: {},
};

/** Full virtual gamepad wire state, fed to `_pf_gamepad`. */
export interface VirtualPadState {
  buttons: number;
  lsX: number;
  lsY: number;
  rsX: number;
  rsY: number;
  lt: number;
  rt: number;
}

export const ZERO_PAD_STATE: VirtualPadState = {
  buttons: 0,
  lsX: 0,
  lsY: 0,
  rsX: 0,
  rsY: 0,
  lt: 0,
  rt: 0,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

function cleanTweaks(raw: unknown): Record<string, PadTweak> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, PadTweak> = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    const t: PadTweak = {};
    if (typeof obj.x === "number" && Number.isFinite(obj.x)) t.x = obj.x;
    if (typeof obj.y === "number" && Number.isFinite(obj.y)) t.y = obj.y;
    if (typeof obj.scale === "number" && Number.isFinite(obj.scale)) {
      t.scale = clamp(obj.scale, PAD_CONSTANTS.tweakScaleMin, PAD_CONSTANTS.tweakScaleMax);
    }
    if (obj.hidden === true) t.hidden = true;
    if (t.x !== undefined || t.y !== undefined || t.scale !== undefined || t.hidden) {
      out[id] = t;
    }
  }
  return out;
}

/** Leniently parse a stored `PadConfig` JSON string (always returns a valid config). */
export function parsePadConfig(json: string | undefined | null): PadConfig {
  if (!json || !json.trim()) {
    return { ...DEFAULT_PAD_CONFIG, controls: {}, controls_narrow: {} };
  }
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ...DEFAULT_PAD_CONFIG, controls: {}, controls_narrow: {} };
    }
    const layout =
      typeof raw.layout === "string" && (PAD_LAYOUTS as readonly string[]).includes(raw.layout)
        ? (raw.layout as PadLayoutPreset)
        : DEFAULT_PAD_CONFIG.layout;
    const opacity =
      typeof raw.opacity === "number" && Number.isFinite(raw.opacity)
        ? clamp(raw.opacity, PAD_CONSTANTS.opacityMin, PAD_CONSTANTS.opacityMax)
        : DEFAULT_PAD_CONFIG.opacity;
    const scale =
      typeof raw.scale === "number" && Number.isFinite(raw.scale)
        ? clamp(raw.scale, PAD_CONSTANTS.scaleMin, PAD_CONSTANTS.scaleMax)
        : DEFAULT_PAD_CONFIG.scale;
    return {
      layout,
      opacity,
      scale,
      controls: cleanTweaks(raw.controls),
      controls_narrow: cleanTweaks(raw.controls_narrow),
    };
  } catch {
    return { ...DEFAULT_PAD_CONFIG, controls: {}, controls_narrow: {} };
  }
}

/** Serialize `PadConfig` cleanly (omitting empty tweak maps, matching Rust & mobile). */
export function serializePadConfig(cfg: PadConfig): string {
  const out: Record<string, unknown> = {
    layout: cfg.layout,
    opacity: clamp(cfg.opacity, PAD_CONSTANTS.opacityMin, PAD_CONSTANTS.opacityMax),
    scale: clamp(cfg.scale, PAD_CONSTANTS.scaleMin, PAD_CONSTANTS.scaleMax),
  };
  const wide = cleanTweaks(cfg.controls);
  const narrow = cleanTweaks(cfg.controls_narrow);
  if (Object.keys(wide).length > 0) out.controls = wide;
  if (Object.keys(narrow).length > 0) out.controls_narrow = narrow;
  return JSON.stringify(out);
}

/** Unpack `(x, y)` `i16` stick pair from `_pf_vpad_stick`'s `u32` return value. */
export function unpackStick(packed: number): [number, number] {
  const x = (packed << 16) >> 16;
  const y = packed >> 16;
  return [x, y];
}

const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

/** Ask the WASM core (`pf_client_core::virtual_pad`) to lay out `cfg` on a `w` × `h` layer. */
export function computePadLayout(mod: PunktfunkModule, cfg: PadConfig, w: number, h: number): PadControl[] {
  if (!mod._pf_vpad_layout || !mod._pf_vpad_layout_ptr || w <= 0 || h <= 0) return [];
  const json = serializePadConfig(cfg);
  const byteLen = UTF8_ENCODER.encode(json).length;
  const ptr = mod.stringToNewUTF8(json);
  try {
    const outLen = mod._pf_vpad_layout(ptr, byteLen, w, h);
    if (!outLen) return [];
    const outPtr = mod._pf_vpad_layout_ptr();
    const raw = UTF8_DECODER.decode(mod.HEAPU8.subarray(outPtr, outPtr + outLen));
    return JSON.parse(raw) as PadControl[];
  } finally {
    mod._free(ptr);
  }
}

/** Ask the WASM core for 8-way D-pad bits. */
export function evalPadDpad(mod: PunktfunkModule, dx: number, dy: number, dead: number): number {
  return mod._pf_vpad_dpad ? mod._pf_vpad_dpad(dx, dy, dead) >>> 0 : 0;
}

/** Ask the WASM core for stick `(x, y)` wire values (`-32767..32767`, `+y` up). */
export function evalPadStick(mod: PunktfunkModule, dx: number, dy: number, radius: number, dead: number): [number, number] {
  return mod._pf_vpad_stick ? unpackStick(mod._pf_vpad_stick(dx, dy, radius, dead)) : [0, 0];
}

/** Ask the WASM core for trigger pull (`0..255`). */
export function evalPadTrigger(mod: PunktfunkModule, y: number, h: number): number {
  return mod._pf_vpad_trigger ? mod._pf_vpad_trigger(y, h) : 0;
}

// --- Touch trackpad gesture engine (ported from Apple `TouchMouse.swift` / Android `TouchInput.kt`) ---

export interface TrackpadSink {
  move(dx: number, dy: number): void;
  button(button: 1 | 3, down: boolean): void;
  scroll(dx: number, dy: number): void;
  onKeyboardGesture?(show: boolean): void;
  onCycleStats?(): void;
}

export interface TrackpadTuning {
  tapSlop: number;
  tapDragWindowMs: number;
  longPressMs: number;
  tapHoldMs: number;
  pointerSens: number;
  accelGain: number;
  accelSpeedFloor: number;
  accelMax: number;
  scrollPxPerNotch: number;
  keyboardSwipeFraction: number;
}

export const TRACKPAD_TUNING: TrackpadTuning = {
  tapSlop: 8,
  tapDragWindowMs: 250,
  longPressMs: 500,
  tapHoldMs: 50,
  pointerSens: 1.3,
  accelGain: 0.6,
  accelSpeedFloor: 0.3,
  accelMax: 3.0,
  scrollPxPerNotch: 48,
  keyboardSwipeFraction: 0.1,
};

interface FingerPos {
  x: number;
  y: number;
}

/**
 * Relative-mouse touchscreen trackpad matching mobile Punktfunk:
 * - 1-finger drag: relative cursor movement with mild acceleration
 * - 1-finger tap: left click (arms a 250 ms tap-and-drag window)
 * - 1-finger hold (500 ms) or tap-then-drag: held left-button drag
 * - 2-finger tap: right click
 * - 2-finger drag: smooth vertical & horizontal scroll
 * - 3-finger swipe up/down: summon/dismiss soft keyboard
 * - 3-finger tap: cycle stats overlay
 */
export class TouchTrackpad {
  private fingers = new Map<number, FingerPos>();
  private sessionActive = false;
  private startX = 0;
  private startY = 0;
  private maxFingers = 0;
  private moved = false;
  private scrolling = false;
  private dragHeld = false;
  private trackId: number | null = null;
  private prevX = 0;
  private prevY = 0;
  private prevTime = 0;
  private carryX = 0;
  private carryY = 0;
  private scrollAnchorX = 0;
  private scrollAnchorY = 0;
  private scrollCarryX = 0;
  private scrollCarryY = 0;
  private kbCount = 0;
  private kbAnchorX = 0;
  private kbAnchorY = 0;
  private kbFired = false;
  private lastTapUp = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTapReleases = new Set<ReturnType<typeof setTimeout>>();

  private readonly sink: TrackpadSink;
  private readonly tuning: TrackpadTuning;

  constructor(sink: TrackpadSink, tuning: TrackpadTuning = TRACKPAD_TUNING) {
    this.sink = sink;
    this.tuning = tuning;
  }

  get active(): boolean {
    return this.sessionActive || this.fingers.size > 0;
  }

  down(id: number, x: number, y: number, timeMs: number): void {
    const starting = this.fingers.size === 0;
    this.fingers.set(id, { x, y });
    if (starting) {
      this.sessionActive = true;
      this.startX = x;
      this.startY = y;
      this.maxFingers = 0;
      this.moved = false;
      this.scrolling = false;
      this.scrollCarryX = 0;
      this.scrollCarryY = 0;
      this.kbCount = 0;
      this.kbFired = false;
      this.dragHeld =
        this.lastTapUp > 0 &&
        timeMs - this.lastTapUp < this.tuning.tapDragWindowMs &&
        Math.abs(x - this.lastTapX) < this.tuning.tapSlop &&
        Math.abs(y - this.lastTapY) < this.tuning.tapSlop;
      this.lastTapUp = 0;
      if (this.dragHeld) this.sink.button(1, true);
      this.trackId = id;
      this.prevX = x;
      this.prevY = y;
      this.prevTime = timeMs;
      this.carryX = 0;
      this.carryY = 0;
      if (!this.dragHeld) this.armLongPress();
    }
    this.maxFingers = Math.max(this.maxFingers, this.fingers.size);
    if (this.fingers.size > 1) this.clearLongPress();
    if (this.fingers.size === 2) {
      const [cx, cy] = this.centroid();
      this.scrollAnchorX = cx;
      this.scrollAnchorY = cy;
    }
  }

  move(id: number, x: number, y: number, timeMs: number, viewportHeight: number, dpr = 1): void {
    if (!this.sessionActive || !this.fingers.has(id)) return;
    this.fingers.set(id, { x, y });
    if (this.fingers.size < 3) this.kbCount = 0;

    if (this.fingers.size === 2) {
      this.stepScroll();
    } else if (this.fingers.size >= 3) {
      this.stepKeyboardSwipe(viewportHeight);
    } else if (!this.scrolling) {
      this.stepSingle(id, x, y, timeMs, dpr);
    }
    if (this.moved) this.clearLongPress();
  }

  up(id: number, timeMs: number): void {
    if (!this.sessionActive && this.fingers.size === 0) return;
    this.clearLongPress();
    this.fingers.delete(id);
    if (this.trackId === id) this.trackId = null;
    if (this.fingers.size > 0 || !this.sessionActive) return;

    this.sessionActive = false;
    if (this.dragHeld) {
      this.dragHeld = false;
      this.sink.button(1, false);
    } else if (!this.moved) {
      if (this.maxFingers >= 3) {
        this.sink.onCycleStats?.();
      } else if (this.maxFingers === 2) {
        this.tapButton(3);
      } else {
        this.tapButton(1);
        this.lastTapUp = timeMs;
        this.lastTapX = this.startX;
        this.lastTapY = this.startY;
      }
    }
  }

  cancel(id: number): void {
    this.clearLongPress();
    this.fingers.delete(id);
    if (this.trackId === id) this.trackId = null;
    if (this.fingers.size === 0) this.abort();
  }

  reset(): void {
    this.fingers.clear();
    this.trackId = null;
    this.lastTapUp = 0;
    this.abort();
  }

  private abort(): void {
    this.clearLongPress();
    for (const t of this.pendingTapReleases) clearTimeout(t);
    this.pendingTapReleases.clear();
    if (this.dragHeld) {
      this.dragHeld = false;
      this.sink.button(1, false);
    }
    this.sessionActive = false;
    this.scrolling = false;
    this.moved = false;
  }

  private armLongPress(): void {
    this.clearLongPress();
    this.longPressTimer = setTimeout(() => {
      this.longPressTimer = null;
      if (this.sessionActive && this.fingers.size === 1 && this.maxFingers === 1 && !this.moved && !this.dragHeld) {
        this.dragHeld = true;
        this.sink.button(1, true);
      }
    }, this.tuning.longPressMs);
  }

  private clearLongPress(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private tapButton(button: 1 | 3): void {
    this.sink.button(button, true);
    if (this.tuning.tapHoldMs <= 0) {
      this.sink.button(button, false);
      return;
    }
    const timer = setTimeout(() => {
      this.pendingTapReleases.delete(timer);
      this.sink.button(button, false);
    }, this.tuning.tapHoldMs);
    this.pendingTapReleases.add(timer);
  }

  private centroid(): [number, number] {
    let sx = 0;
    let sy = 0;
    for (const p of this.fingers.values()) {
      sx += p.x;
      sy += p.y;
    }
    const n = this.fingers.size || 1;
    return [sx / n, sy / n];
  }

  private stepSingle(id: number, x: number, y: number, timeMs: number, dpr: number): void {
    if (Math.abs(x - this.startX) > this.tuning.tapSlop || Math.abs(y - this.startY) > this.tuning.tapSlop) {
      this.moved = true;
    }
    if (this.trackId !== id) {
      this.trackId = id;
      this.prevX = x;
      this.prevY = y;
      this.prevTime = timeMs;
      return;
    }
    const scale = dpr > 0 ? dpr : 1;
    const dx = (x - this.prevX) * scale;
    const dy = (y - this.prevY) * scale;
    const dtMs = Math.max(timeMs - this.prevTime, 1);
    this.prevX = x;
    this.prevY = y;
    this.prevTime = timeMs;
    const speed = Math.hypot(dx, dy) / dtMs;
    const accel = Math.min(1 + this.tuning.accelGain * Math.max(speed - this.tuning.accelSpeedFloor, 0), this.tuning.accelMax);
    const gain = this.tuning.pointerSens * accel;
    this.carryX += dx * gain;
    this.carryY += dy * gain;
    const outX = Math.trunc(this.carryX);
    const outY = Math.trunc(this.carryY);
    if (outX !== 0 || outY !== 0) {
      this.carryX -= outX;
      this.carryY -= outY;
      this.sink.move(outX, outY);
    }
  }

  private stepScroll(): void {
    const [cx, cy] = this.centroid();
    if (!this.scrolling) {
      const dist = Math.hypot(cx - this.scrollAnchorX, cy - this.scrollAnchorY);
      if (dist < this.tuning.tapSlop) return;
      this.scrolling = true;
      this.moved = true;
    }
    const dxPx = cx - this.scrollAnchorX;
    const dyPx = this.scrollAnchorY - cy; // finger up → positive wire scroll
    this.scrollAnchorX = cx;
    this.scrollAnchorY = cy;
    this.scrollCarryX += (dxPx / this.tuning.scrollPxPerNotch) * 120;
    this.scrollCarryY += (dyPx / this.tuning.scrollPxPerNotch) * 120;
    const outX = Math.trunc(this.scrollCarryX);
    const outY = Math.trunc(this.scrollCarryY);
    if (outX !== 0 || outY !== 0) {
      this.scrollCarryX -= outX;
      this.scrollCarryY -= outY;
      this.sink.scroll(outX, outY);
    }
  }

  private stepKeyboardSwipe(viewportHeight: number): void {
    const [cx, cy] = this.centroid();
    if (this.fingers.size !== this.kbCount) {
      this.kbCount = this.fingers.size;
      this.kbAnchorX = cx;
      this.kbAnchorY = cy;
    } else {
      const dy = cy - this.kbAnchorY;
      const dx = cx - this.kbAnchorX;
      if (Math.abs(dy) > this.tuning.tapSlop || Math.abs(dx) > this.tuning.tapSlop) {
        this.moved = true;
      }
      if (!this.kbFired && viewportHeight > 0 && Math.abs(dy) >= viewportHeight * this.tuning.keyboardSwipeFraction) {
        this.kbFired = true;
        this.sink.onKeyboardGesture?.(dy < 0);
      }
    }
    this.scrolling = false;
    this.trackId = null;
  }
}

// --- Soft keyboard fallback US-VK mapping --------------------------------------------------

const US_SHIFTED: Readonly<Record<string, number>> = {
  "!": 0x31, "@": 0x32, "#": 0x33, "$": 0x34, "%": 0x35, "^": 0x36, "&": 0x37, "*": 0x38, "(": 0x39, ")": 0x30,
  "_": 0xbd, "+": 0xbb, "{": 0xdb, "}": 0xdd, "|": 0xdc, ":": 0xba, "\"": 0xde, "<": 0xbc, ">": 0xbe, "?": 0xbf, "~": 0xc0,
};

const US_PLAIN: Readonly<Record<string, number>> = {
  " ": 0x20, "\n": 0x0d, "\t": 0x09,
  "-": 0xbd, "=": 0xbb, "[": 0xdb, "]": 0xdd, "\\": 0xdc, ";": 0xba, "'": 0xde, ",": 0xbc, ".": 0xbe, "/": 0xbf, "`": 0xc0,
};

/** Best-effort US virtual-key fallback for hosts that lack `HOST_CAP_TEXT_INPUT`. */
export function charToVk(ch: string): { vk: number; shift: boolean } | null {
  if (ch.length !== 1) return null;
  const code = ch.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) return { vk: code - 0x20, shift: false };
  if (code >= 0x41 && code <= 0x5a) return { vk: code, shift: true };
  if (code >= 0x30 && code <= 0x39) return { vk: code, shift: false };
  if (US_PLAIN[ch] !== undefined) return { vk: US_PLAIN[ch]!, shift: false };
  if (US_SHIFTED[ch] !== undefined) return { vk: US_SHIFTED[ch]!, shift: true };
  return null;
}
