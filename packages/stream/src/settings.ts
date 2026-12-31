// What this browser has been told to prefer, and where that is kept.
//
// These are the knobs the engine already takes — `StreamOptions`, the tunable half of
// `EngineOptions` — with somewhere to live between sessions. They are in the library rather than
// the app because every one of them is about the session or the wire: a second consumer wants
// the same store, and none of it is wording or layout.
//
// `localStorage` under one namespaced key, the same shape `hosts` uses next door. Nothing here
// is secret and losing it costs a re-pick, not a re-pair.
//
// Global rather than per-host. A machine-by-machine override is the obvious extension and is
// deliberately not here yet: it doubles the settings surface to serve a case — two hosts wanting
// different bitrates from the same browser — that no one has hit.

import { TOUCH_MODES, type TouchMode } from "./virtual-pad.ts";

/** Stats overlay depth, in `punktfunk_core::hud::StatsVerbosity` order. */
export const STATS_TIERS = ["off", "compact", "normal", "detailed"] as const;
export type StatsTier = (typeof STATS_TIERS)[number];

/** The overlay's corner, as every client stores `hud_placement`. */
export const HUD_CORNERS = ["topLeading", "topTrailing", "bottomLeading", "bottomTrailing"] as const;
export type HudCorner = (typeof HUD_CORNERS)[number];

/** The overlay's size in percent — `punktfunk_core::hud::STATS_SCALE_PCTS`. */
export const STATS_SCALES = [75, 100, 125, 150, 175, 200] as const;

/** Everything a person can choose. `width`/`height` of 0 mean "whatever the window is". */
export interface Settings {
  width: number;
  height: number;
  fps: number;
  /** `0` is Automatic: the host picks the rate the link carries and follows it. */
  bitrateKbps: number;
  /** Which video plane to prefer. `auto` takes WebGPU where the engine has it. */
  videoBackend: "auto" | "webgl2" | "webgpu";
  audio: boolean;
  /** Send the keyboard, pointer and gamepads to the host. */
  captureInput: boolean;
  /**
   * How the mouse is sent. `absolute` puts the remote cursor where the local one is, which is
   * what a desktop wants; `capture` takes pointer lock and sends relative motion, which is the
   * only thing a game with mouselook can use.
   */
  pointer: "absolute" | "capture";
  /** Renegotiate the stream's size when the window changes. Off by default — a mid-session
   *  rebuild is disruptive on the host, so it is a choice rather than a behaviour. */
  resizeStream: boolean;
  /** Stick travel below this is rest, 0–1. */
  deadzone: number;
  /** How much the stats overlay shows when a stream starts. */
  statsTier: StatsTier;
  /** Punktfunk's pipeline view (capture to glass, p50/p95) instead of the figures Moonlight shows. */
  advancedStats: boolean;
  /** The codec to ask the host for first; `auto` leaves the pick to the host. */
  codec: "auto" | "h264" | "hevc" | "av1";
  /** Offer 10-bit HDR where this browser and display can show it. */
  hdr: boolean;
  /** Scroll the other way from what the wheel or trackpad says. */
  invertScroll: boolean;
  /** Lock the pointer with the mouse's own counts, before this device's pointer speed. */
  rawMouse: boolean;
  /** Go fullscreen when a stream starts from a click, and back when it ends. */
  fullscreen: boolean;
  /** Where the stats overlay sits. */
  hudPlacement: HudCorner;
  /** The stats overlay's size in percent, on top of the page's own. */
  statsScalePct: number;
  /** Say how to leave for a few seconds when a stream starts. */
  exitHint: boolean;
  /** Settings list their advanced rows. Hiding a row keeps its value. */
  showAdvanced: boolean;
  /** The in-stream shortcuts blob (`Shortcuts`); empty is this client's defaults. */
  shortcuts: string;
  /** The virtual controller layout blob (`PadConfig` JSON); empty is the default preset. */
  virtualPad: string;
  /** How touchscreen fingers drive the host: relative `trackpad` mouse or `direct` touch. */
  touchMode: TouchMode;
}

export const DEFAULTS: Settings = {
  width: 0,
  height: 0,
  fps: 60,
  bitrateKbps: 0,
  videoBackend: "auto",
  audio: true,
  captureInput: true,
  pointer: "absolute",
  resizeStream: false,
  deadzone: 0.05,
  statsTier: "off",
  advancedStats: false,
  codec: "auto",
  hdr: true,
  invertScroll: false,
  rawMouse: false,
  fullscreen: true,
  hudPlacement: "topTrailing",
  statsScalePct: 100,
  exitHint: true,
  showAdvanced: false,
  shortcuts: "",
  virtualPad: "",
  touchMode: "trackpad",
};

const KEY = "pf.settings";
const CODECS: ReadonlyArray<Settings["codec"]> = ["auto", "h264", "hevc", "av1"];

/** What storage refused to keep, so the next read and write still see it. Null while storage works. */
let held: Settings | null = null;

/**
 * `get` returns the stored values merged over the defaults, never trusted to be complete: a build
 * that adds a setting must not find `undefined` in the field it just introduced, and one that
 * removes a setting must not carry the dead key forward. When storage refuses a write, the
 * choices stay in memory for this visit and `get` returns them.
 */
export const settings = {
  get(): Settings {
    if (held) return { ...held };
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? "") as Partial<Settings>;
      return sane({ ...DEFAULTS, ...raw });
    } catch {
      return { ...DEFAULTS };
    }
  },
  set(patch: Partial<Settings>): Settings {
    const next = sane({ ...settings.get(), ...patch });
    // Only a value that differs from the default is a choice worth keeping, so a default that
    // changes later still reaches everyone who never picked otherwise.
    const chosen = Object.fromEntries(
      Object.entries(next).filter(([k, v]) => v !== DEFAULTS[k as keyof Settings]),
    );
    try {
      localStorage.setItem(KEY, JSON.stringify(chosen));
      held = null;
    } catch {
      // Storage blocked or full: this visit keeps the choice in memory.
      held = next;
    }
    return next;
  },
  /** Back to the defaults, in storage and in memory. */
  reset(): Settings {
    held = null;
    try {
      localStorage.removeItem(KEY);
    } catch {
      // Storage blocked: nothing was kept to remove.
    }
    return { ...DEFAULTS };
  },
};

/**
 * Clamp what came out of storage to what the wire will accept.
 *
 * The even-dimension rule is the one that bites: H.264 and HEVC are 4:2:0, so an odd width or
 * height has no valid chroma grid and the host refuses the session outright. A hand-edited
 * `localStorage`, or a preset that met a device pixel ratio, can both produce one.
 */
function sane(s: Settings): Settings {
  const even = (px: number) => (px > 0 ? Math.max(2, Math.floor(px) & ~1) : 0);
  return {
    ...s,
    width: even(s.width),
    height: even(s.height),
    fps: Math.min(240, Math.max(1, Math.round(s.fps) || DEFAULTS.fps)),
    bitrateKbps: s.bitrateKbps > 0 ? Math.min(200_000, Math.max(500, Math.round(s.bitrateKbps))) : 0,
    deadzone: Math.min(0.5, Math.max(0, s.deadzone)),
    statsTier: STATS_TIERS.includes(s.statsTier) ? s.statsTier : DEFAULTS.statsTier,
    advancedStats: s.advancedStats === true,
    codec: CODECS.includes(s.codec) ? s.codec : DEFAULTS.codec,
    hdr: s.hdr !== false,
    invertScroll: s.invertScroll === true,
    rawMouse: s.rawMouse === true,
    fullscreen: s.fullscreen !== false,
    hudPlacement: HUD_CORNERS.includes(s.hudPlacement) ? s.hudPlacement : DEFAULTS.hudPlacement,
    statsScalePct: (STATS_SCALES as readonly number[]).includes(s.statsScalePct) ? s.statsScalePct : DEFAULTS.statsScalePct,
    exitHint: s.exitHint !== false,
    showAdvanced: s.showAdvanced === true,
    shortcuts: typeof s.shortcuts === "string" ? s.shortcuts : DEFAULTS.shortcuts,
    virtualPad: typeof s.virtualPad === "string" ? s.virtualPad : DEFAULTS.virtualPad,
    touchMode: TOUCH_MODES.includes(s.touchMode) ? s.touchMode : DEFAULTS.touchMode,
  };
}
