// Browser events in, host input out.
//
// The only file that reads a `KeyboardEvent`, a `PointerEvent` or `navigator.getGamepads()`.
// What it produces is the vocabulary core's `InputKind` documents: a Windows virtual-key code
// per physical key, GameStream button ids for the mouse, wheel notches in 120ths, stick values
// with +y up. Rust encodes; this decides what to say and when.
//
// Attached while a session streams and detached the moment it stops, so a page that shows the
// picker again is not still swallowing its own keystrokes.

import type { ConsoleFeel } from "./console-bridge.ts";
import type { PasteSource } from "./clipboard.ts";
import type { PunktfunkModule } from "./emscripten.ts";
import { apple, webkitOnApple } from "./platform.ts";
import { type Action, type Device, Engine, keyName, MODIFIER_VKS, type Out, type Shortcuts } from "./shortcuts.ts";
import { TouchTrackpad, type TouchMode } from "./virtual-pad.ts";

/** `InputKind`, by number. Kept beside the wire it mirrors. */
const KIND = {
  KEY_DOWN: 0,
  KEY_UP: 1,
  MOUSE_MOVE: 2,
  MOUSE_MOVE_ABS: 3,
  MOUSE_BUTTON_DOWN: 4,
  MOUSE_BUTTON_UP: 5,
  MOUSE_SCROLL: 6,
  TOUCH_DOWN: 9,
  TOUCH_MOVE: 10,
  TOUCH_UP: 11,
} as const;

/** Core's `gamepad::BTN_*`, indexed by the Standard Gamepad button order. */
const STANDARD_BUTTONS: readonly number[] = [
  0x1000, // 0 A
  0x2000, // 1 B
  0x4000, // 2 X
  0x8000, // 3 Y
  0x0100, // 4 LB
  0x0200, // 5 RB
  0, // 6 LT — an axis on the wire
  0, // 7 RT
  0x0020, // 8 Back
  0x0010, // 9 Start
  0x0040, // 10 LS click
  0x0080, // 11 RS click
  0x0001, // 12 D-pad up
  0x0002, // 13 down
  0x0004, // 14 left
  0x0008, // 15 right
  0x0400, // 16 Guide
];

/**
 * `KeyboardEvent.code` → Windows virtual-key code, which is what the wire carries and what
 * the host maps back to its own keyboard. Physical position, not what the key prints: a layout
 * is the host's business. Unlisted keys (media, browser shortcuts) are not sent.
 */
const VK: Readonly<Record<string, number>> = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0d, Pause: 0x13, CapsLock: 0x14,
  Escape: 0x1b, Space: 0x20, PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28, PrintScreen: 0x2c,
  Insert: 0x2d, Delete: 0x2e,
  Digit0: 0x30, Digit1: 0x31, Digit2: 0x32, Digit3: 0x33, Digit4: 0x34, Digit5: 0x35,
  Digit6: 0x36, Digit7: 0x37, Digit8: 0x38, Digit9: 0x39,
  KeyA: 0x41, KeyB: 0x42, KeyC: 0x43, KeyD: 0x44, KeyE: 0x45, KeyF: 0x46, KeyG: 0x47,
  KeyH: 0x48, KeyI: 0x49, KeyJ: 0x4a, KeyK: 0x4b, KeyL: 0x4c, KeyM: 0x4d, KeyN: 0x4e,
  KeyO: 0x4f, KeyP: 0x50, KeyQ: 0x51, KeyR: 0x52, KeyS: 0x53, KeyT: 0x54, KeyU: 0x55,
  KeyV: 0x56, KeyW: 0x57, KeyX: 0x58, KeyY: 0x59, KeyZ: 0x5a,
  MetaLeft: 0x5b, MetaRight: 0x5c, ContextMenu: 0x5d,
  Numpad0: 0x60, Numpad1: 0x61, Numpad2: 0x62, Numpad3: 0x63, Numpad4: 0x64, Numpad5: 0x65,
  Numpad6: 0x66, Numpad7: 0x67, Numpad8: 0x68, Numpad9: 0x69, NumpadMultiply: 0x6a,
  NumpadAdd: 0x6b, NumpadEnter: 0x6c, NumpadSubtract: 0x6d, NumpadDecimal: 0x6e, NumpadDivide: 0x6f,
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75, F7: 0x76, F8: 0x77, F9: 0x78,
  F10: 0x79, F11: 0x7a, F12: 0x7b, F13: 0x7c, F14: 0x7d, F15: 0x7e, F16: 0x7f, F17: 0x80,
  F18: 0x81, F19: 0x82, F20: 0x83, F21: 0x84, F22: 0x85, F23: 0x86, F24: 0x87,
  NumLock: 0x90, ScrollLock: 0x91,
  ShiftLeft: 0xa0, ShiftRight: 0xa1, ControlLeft: 0xa2, ControlRight: 0xa3, AltLeft: 0xa4,
  AltRight: 0xa5,
  Semicolon: 0xba, Equal: 0xbb, Comma: 0xbc, Minus: 0xbd, Period: 0xbe, Slash: 0xbf,
  Backquote: 0xc0, BracketLeft: 0xdb, Backslash: 0xdc, BracketRight: 0xdd, Quote: 0xde,
  IntlBackslash: 0xe2,
  // The keys a US board lacks: ろ (ABNT2 /), ¥, the ABNT2 keypad dot, 한/영 (かな), 한자 (英数),
  // 変換, 無変換 and ひらがな.
  IntlRo: 0xc1, IntlYen: 0xe1, NumpadComma: 0xc2, Lang1: 0x15, Lang2: 0x19, Convert: 0x1c,
  NonConvert: 0x1d, KanaMode: 0xf2,
};

/** What a key press says about its place. */
type Press = Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "altKey" | "metaKey">;

/** Whether this keyboard's keys left of 1 and left of Z arrive under each other's `code`. */
let reversed = false;

/**
 * The `code` of the place a pressed key is in. WebKit passes on macOS's codes for the keys left
 * of 1 and left of Z, which an ISO keyboard has the wrong way round; Chrome and Firefox put them
 * right. What the two type tells an ISO keyboard, and that holds until one says otherwise.
 */
export function place(e: Press): string {
  const { code, key } = e;
  if ((code !== "Backquote" && code !== "IntlBackslash") || !webkitOnApple()) return code;
  if ((key.length === 1 || key === "Dead") && !e.ctrlKey && !e.altKey && !e.metaKey) {
    // A Mac has it for every ISO keyboard but keeps a British one's codes, as the Mac client
    // does. An iPad has it for Apple's own keyboards alone.
    const mac = navigator.maxTouchPoints === 0;
    if (code === "Backquote") reversed = (mac ? "<>\\|íÍ][ùÙżŻ" : "<>íÍùÙżŻ").includes(key);
    else if (mac) reversed ||= !"§±".includes(key);
    else if ("<>íÍùÙżŻ".includes(key)) reversed = false;
    else if (key === "Dead" || "^°@#²ºª0".includes(key)) reversed = true;
  }
  if (!reversed) return code;
  return code === "Backquote" ? "IntlBackslash" : "Backquote";
}

/** Browser `MouseEvent.button` → GameStream button id (X1/X2 are 4/5 there). */
const MOUSE_BUTTON: readonly number[] = [1, 2, 3, 4, 5];

/** `MouseEvent.buttons` bits, each with the `button` index it stands for: right is the second
 *  bit but the third index. */
const BUTTON_BITS: ReadonlyArray<readonly [bit: number, button: number]> = [
  [1, 0],
  [2, 2],
  [4, 1],
  [8, 3],
  [16, 4],
];

/** Both Meta keys' virtual-key codes. */
const META: ReadonlySet<number> = new Set([0x5b, 0x5c]);

/** Left and right Shift, Ctrl and Alt, as the one modifier a shortcut names. */
const FOLD: Readonly<Record<number, number>> = { 0xa0: 0x10, 0xa1: 0x10, 0xa2: 0x11, 0xa3: 0x11, 0xa4: 0x12, 0xa5: 0x12 };

/** The stored name of the key an event names, for a recorded shortcut; undefined for a key the
 *  wire lacks. */
export function shortcutKey(e: Press): string | undefined {
  const vk = VK[place(e)];
  return vk === undefined ? undefined : keyName(FOLD[vk] ?? vk);
}

/** A standard-mapping pad's pressed buttons as core's `gamepad::BTN_*` bits. */
export function padButtons(g: Gamepad): number {
  let buttons = 0;
  g.buttons.forEach((b, i) => {
    if (b.pressed && STANDARD_BUTTONS[i]) buttons |= STANDARD_BUTTONS[i]!;
  });
  return buttons;
}

/** One wheel notch on the wire. */
const WHEEL_NOTCH = 120;

/** Sticks: the browser gives −1..1, the wire wants i16. */
const STICK = 32767;

export interface InputOptions {
  /** The surface the pointer is measured against: the stream's own size in pixels. */
  streamWidth: number;
  streamHeight: number;
  /** `absolute` maps the local cursor onto the remote one; `capture` takes pointer lock and
   *  sends relative motion. Stick travel below `deadzone` is rest. */
  pointer: "absolute" | "capture";
  deadzone: number;
  /** Scroll against the wheel's own direction. */
  invertScroll?: boolean;
  /** Under pointer lock, ask for the mouse's own counts in place of the OS pointer's travel. */
  rawMouse?: boolean;
  /** The bindings the keyboard and each pad run on, read when the pipe is made. Pass only the
   *  actions `onShortcut` performs. */
  shortcuts?: Shortcuts;
  /** A shortcut fired, on a pad or the keyboard; its keys never reach the host. The remote's
   *  Back fires `ring`. */
  onShortcut?: (action: Action, device: Device) => void;
  /** A paste shortcut went down. A promise holds it and every key behind it back until this
   *  device's clipboard reached the host. */
  onPaste?: (source: PasteSource) => Promise<void> | null;
  /** How touch pointers on the stream canvas are translated: raw `direct` touch (default) or
   *  relative-mouse `trackpad` gestures matching the mobile clients. */
  touchMode?: TouchMode;
  /** Three-finger vertical swipe in trackpad mode: `true` = show soft keyboard, `false` = hide. */
  onKeyboardGesture?: (show: boolean) => void;
  /** Three-finger tap in trackpad mode: cycle stats overlay tier. */
  onCycleStats?: () => void;
}

/** Where the clipboard for `e` comes from, when `e` is a shortcut apps paste on. The browser has
 *  one of its own per platform and sends a `paste` event for it alone: on a Mac Cmd+V, so Ctrl+V,
 *  which a Windows or Linux host pastes on, has to read. */
export function pasteSource(e: KeyboardEvent): PasteSource | undefined {
  if (e.altKey) return undefined;
  const v = /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() === "v" : e.code === "KeyV";
  const pastes = e.code === "Insert" ? e.shiftKey && !e.ctrlKey && !e.metaKey : v && e.ctrlKey !== e.metaKey;
  if (!pastes) return undefined;
  return apple() === e.metaKey ? "event" : "read";
}

/**
 * A TV remote's Back. Samsung's runtime sends it as `code: "Escape"` with `key: "XF86Back"` and
 * `keyCode` 10009; the page's way out of a stream is this key, so it opens the menu and is never
 * forwarded to the host as Escape — a keyboard's Escape still is.
 */
export function tvBack(e: KeyboardEvent): boolean {
  return e.key === "XF86Back" || e.keyCode === 10009;
}

/**
 * Every listener the session needs, on one canvas. `attach` starts them, `detach` removes
 * every one; `poll` reads the gamepads and is called once per frame by the engine's loop.
 */
export class InputPipe {
  private readonly off: Array<() => void> = [];
  /** Fractional wheel travel carried to the next event, so slow scrolls still arrive. */
  private wheel = { x: 0, y: 0 };
  /** Fractional locked-pointer travel carried to the next event. The wire takes whole counts,
   *  and a display scale or page zoom makes `movementX` a fraction of one: a 1 kHz mouse
   *  moving slowly sends nothing but such events. */
  private motion = { x: 0, y: 0 };
  private touches = new Map<number, number>();
  /** Keys and mouse buttons (`MouseEvent.buttons`) the host holds down, for a lost focus to let go of. */
  private keys = new Set<number>();
  /** The `place` each key down was read at, by its `code`. */
  private readonly downAt = new Map<string, string>();
  /** Keys that went down while Meta was held. macOS sends no keyup for those, so Meta's own
   *  release lets go of them. */
  private underMeta = new Set<number>();
  private held = 0;
  /** The keys held back behind a paste shortcut, in order. */
  private waiting: Array<[kind: number, vk: number]> | null = null;
  /** The Caps Lock state the host was last sent, undefined before the first. Only a Caps Lock
   *  event on the stream path writes it, and a blur leaves it: the host's lock stays as it is. */
  private hostCaps: boolean | undefined;
  /** The keyboard's shortcuts. Its ids are VKs with the modifiers folded (`FOLD`). */
  private readonly kb: Engine;
  /** The side of a folded modifier the host holds, by the engine's id. */
  private sides = new Map<number, number>();
  /** Per pad: its shortcuts, the buttons physically down, and the buttons the host holds. */
  private padState = new Map<number, { engine: Engine; physical: number; host: number }>();
  /** Relative-mouse touchscreen gesture engine (active when `opts.touchMode === "trackpad"`). */
  private readonly trackpad: TouchTrackpad;
  /** True while touch is the active pointer device (starts true on coarse-only touchscreens). */
  private touchActive: boolean;

  constructor(
    private readonly mod: PunktfunkModule,
    private readonly canvas: HTMLCanvasElement,
    private opts: InputOptions,
  ) {
    this.kb = new Engine(opts.shortcuts?.bindings ?? [], "key");
    this.touchActive =
      typeof matchMedia === "function" &&
      matchMedia("(pointer: coarse)").matches &&
      !matchMedia("(pointer: fine)").matches;
    this.trackpad = new TouchTrackpad({
      move: (dx, dy) => this.mod._pf_input(KIND.MOUSE_MOVE, 0, dx, dy, 0),
      button: (btn, down) => this.mod._pf_input(down ? KIND.MOUSE_BUTTON_DOWN : KIND.MOUSE_BUTTON_UP, btn, 0, 0, 0),
      scroll: (dx, dy) => {
        const sign = this.opts.invertScroll ? -1 : 1;
        // `flags = 1` (`SCROLL_FLAG_PRECISE`): finger-distance continuous scroll on capable hosts.
        if (dy) this.mod._pf_input(KIND.MOUSE_SCROLL, 0, dy * sign, 0, 1);
        if (dx) this.mod._pf_input(KIND.MOUSE_SCROLL, 1, dx * sign, 0, 1);
      },
      onKeyboardGesture: (show) => this.opts.onKeyboardGesture?.(show),
      onCycleStats: () => this.opts.onCycleStats?.(),
    });
  }

  /** Is the pointer locked to the canvas right now? Asking the document rather than tracking a
   *  flag: the browser releases the lock on its own (Escape, losing the tab) and never asks. */
  get captured(): boolean {
    return document.pointerLockElement === this.canvas;
  }

  /** True while touch trackpad mode is driving the host pointer with relative deltas, so the
   *  host must composite its cursor into the video stream instead of expecting a local CSS one. */
  get trackpadCursor(): boolean {
    return this.opts.touchMode === "trackpad" && this.touchActive;
  }

  /**
   * Change what can change mid-session: the pointer mode, the deadzone, and the stream size a
   * reconfigure just negotiated. Leaving `capture` releases the lock immediately — a mode the
   * shell has turned off must not still be holding the mouse.
   */
  tune(next: Partial<InputOptions>): void {
    const was = this.opts.pointer;
    const wasTouch = this.opts.touchMode;
    this.opts = { ...this.opts, ...next };
    // Only a real move away from capture releases. Tuning the deadzone, or the size a
    // reconfigure just negotiated, must not drop a lock someone took by hand.
    if (was === "capture" && this.opts.pointer !== "capture" && this.captured) {
      document.exitPointerLock();
    }
    if (wasTouch === "trackpad" && this.opts.touchMode !== "trackpad") {
      this.trackpad.reset();
    }
  }

  /**
   * Take or release the pointer now, whatever the mode says.
   *
   * The mode decides whether a click on the picture grabs the mouse; this is the shell's own
   * button, and it has to work either way. Taking the lock needs a user gesture, so this only
   * succeeds when called from one.
   */
  capture(on: boolean): void {
    if (on === this.captured) return;
    if (on) this.lock();
    else document.exitPointerLock();
  }

  /**
   * Lock the pointer to the canvas. A plain lock reports the OS pointer's travel, its speed and
   * acceleration included, in every browser. `rawMouse` asks for the mouse's own counts instead;
   * a browser that has none rejects with `NotSupportedError` and gets the plain lock. Any other
   * refusal (no gesture, an exit too recent) is not an error worth propagating. A browser with no
   * pointer lock at all leaves the click as absolute input.
   */
  private lock(): void {
    if (typeof this.canvas.requestPointerLock !== "function") return;
    const plain = () => Promise.resolve(this.canvas.requestPointerLock()).catch(() => {});
    if (!this.opts.rawMouse) return void plain();
    void Promise.resolve(this.canvas.requestPointerLock({ unadjustedMovement: true })).catch((e: unknown) =>
      (e as DOMException | undefined)?.name === "NotSupportedError" ? plain() : undefined,
    );
  }

  attach(): void {
    const c = this.canvas;
    c.tabIndex = 0;
    c.style.touchAction = "none";
    this.on(window, "keydown", (e: KeyboardEvent) => this.key(e, true));
    this.on(window, "keyup", (e: KeyboardEvent) => this.key(e, false));
    this.on(c, "pointerdown", (e: PointerEvent) => this.pointer(e, "down"));
    // Mouse motion raw where the browser has it (Chromium): `pointermove` arrives once a frame,
    // which holds every move back by up to a refresh. Touch keeps `pointermove`.
    if ("onpointerrawupdate" in c) {
      this.on(c, "pointerrawupdate" as "pointermove", (e: PointerEvent) => {
        if (e.pointerType !== "touch") this.pointer(e, "move");
      });
      // A second button pressed while one is held may come only as `pointermove`.
      this.on(c, "pointermove", (e: PointerEvent) => {
        if (e.pointerType === "touch") this.pointer(e, "move");
        else this.press(e.buttons);
      });
    } else {
      this.on(c, "pointermove", (e: PointerEvent) => this.pointer(e, "move"));
    }
    this.on(c, "pointerup", (e: PointerEvent) => this.pointer(e, "up"));
    this.on(c, "pointercancel", (e: PointerEvent) => this.pointer(e, "up"));
    this.on(c, "wheel", (e: WheelEvent) => this.scroll(e), { passive: false });
    this.on(c, "contextmenu", (e: Event) => e.preventDefault());
    // Back and forward navigate the page by default; the host gets both buttons from the pointer events.
    const side = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
    };
    this.on(c, "mouseup", side);
    this.on(c, "auxclick", side);
    // A release that lands in another window or tab never comes back here.
    this.on(window, "blur", () => this.release());
    this.on(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") this.release();
    });
    // The pad set is polled; these only keep the arrival and removal events honest.
    this.on(window, "gamepadconnected", (e: GamepadEvent) => this.arrive(e.gamepad));
    this.on(window, "gamepaddisconnected", (e: GamepadEvent) => this.leave(e.gamepad.index));
    for (const g of navigator.getGamepads()) if (g) this.arrive(g);
    c.focus();
  }

  /** The host lets go of every key, button, pad and finger, then every listener goes. After the
   *  session ended those sends go nowhere. */
  detach(): void {
    this.release();
    this.goOn();
    this.trackpad.reset();
    for (const slot of this.touches.values()) this.mod._pf_input(KIND.TOUCH_UP, slot, 0, 0, 0);
    this.touches.clear();
    for (const f of this.off.splice(0)) f();
    for (const pad of [...this.padState.keys()]) this.leave(pad);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  /**
   * Once per frame: the pads. Buttons go through the pad's shortcuts, which decide what the host
   * holds; that and the sticks are sent whole, and Rust sends what changed. A bit that flips back
   * within one frame is sent between, so a tap's release is never folded away.
   */
  poll(): void {
    const now = performance.now();
    for (const g of navigator.getGamepads()) {
      const p = g && this.padState.get(g.index);
      if (!g || !p) continue;
      const buttons = padButtons(g);
      const outs: Out[] = [];
      for (let bit = 1, changed = buttons ^ p.physical; changed; bit <<= 1) {
        if (!(changed & bit)) continue;
        changed &= ~bit;
        outs.push(...p.engine.step(bit, (buttons & bit) !== 0, now));
      }
      p.physical = buttons;
      outs.push(...p.engine.tick(now));
      const stick = (v: number | undefined) => {
        const x = v ?? 0;
        return Math.abs(x) < this.opts.deadzone ? 0 : Math.round(x * STICK);
      };
      const trigger = (i: number) => Math.round((g.buttons[i]?.value ?? 0) * 255);
      // Browser sticks are +y down; the wire is +y up.
      const send = () =>
        this.mod._pf_gamepad(
          g.index, p.host,
          stick(g.axes[0]), -stick(g.axes[1]),
          stick(g.axes[2]), -stick(g.axes[3]),
          trigger(6), trigger(7),
        );
      let touched = 0;
      for (const o of outs) {
        if ("fire" in o) {
          // The lift reaches the host before the action runs.
          if (touched) send();
          touched = 0;
          this.fire(o, "pad");
          continue;
        }
        const [mask, down] = "forward" in o ? o.forward : [o.lift.reduce((a, b) => a | b, 0), false];
        const next = down ? p.host | mask : p.host & ~mask;
        const flip = next ^ p.host;
        if (touched & flip) {
          send();
          touched = 0;
        }
        touched |= flip;
        p.host = next;
      }
      send();
    }
  }

  // --- keyboard --------------------------------------------------------------------------
  private key(e: KeyboardEvent, down: boolean): void {
    // A field elsewhere on the page keeps its keys (the HUD has none, but a consumer's might), and
    // so does the page's own menu while it has focus. The field a paste borrows the focus for does not.
    const t = e.target as HTMLElement | null;
    const local =
      !!t && t.dataset?.pfKeys !== "stream" && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable || !!t.closest?.("[data-pf-keys=local]"));
    // The release goes where its press went: `place` can learn better in between.
    const at = down && !e.repeat ? place(e) : (this.downAt.get(e.code) ?? e.code);
    if (down) this.downAt.set(e.code, at);
    else this.downAt.delete(e.code);
    const vk = VK[at];
    // A release reaches the shortcuts wherever it lands: in the menu, a field, or after a chord.
    if (local) {
      if (!down && vk !== undefined) this.feed(vk, false, false);
      return;
    }
    if (tvBack(e)) {
      e.preventDefault();
      if (down && !e.repeat) this.opts.onShortcut?.("ring", "key");
      return;
    }
    if (vk === undefined) return;
    const source = down && !e.repeat ? pasteSource(e) : undefined;
    const pasted = source && this.opts.onPaste?.(source);
    if (pasted) {
      this.waiting ??= [];
      void pasted.finally(() => this.goOn());
    }
    // Before the repeat check: a held Tab's own repeat would walk focus off the canvas. The
    // browser's own paste stays, for the event it sends.
    if (!pasted || source === "read") e.preventDefault();
    // Held keys repeat on the host; the browser's own repeat would double them.
    if (down && e.repeat) return;
    // Apple: the lock's state goes out, not the key's edges. The host toggles on a press, so a
    // state other than the one it was last sent is one tap, never held, and a chord still matches.
    if (e.code === "CapsLock" && apple() && e.getModifierState) {
      const on = e.getModifierState("CapsLock");
      if (on !== this.hostCaps) {
        this.hostCaps = on;
        this.feed(vk, true, e.metaKey);
        this.feed(vk, false, e.metaKey);
      }
      return;
    }
    this.feed(vk, down, e.metaKey);
  }

  /** One key through the keyboard's shortcuts; what they forward reaches the host. */
  private feed(vk: number, down: boolean, meta: boolean): void {
    const id = FOLD[vk] ?? vk;
    if (down && id !== vk && !this.sides.has(id)) this.sides.set(id, vk);
    for (const o of this.kb.step(id, down, performance.now())) {
      if ("fire" in o) this.fire(o, "key");
      else if ("lift" in o) for (const k of o.lift) this.up(this.side(k));
      else if (!o.forward[1]) this.up(this.side(o.forward[0]));
      else {
        const real = this.sides.get(o.forward[0]) ?? o.forward[0];
        this.keys.add(real);
        if (meta && !META.has(real)) this.underMeta.add(real);
        this.send(KIND.KEY_DOWN, real);
      }
    }
  }

  /** One key edge to the host, behind a paste that waits for the clipboard. */
  private send(kind: number, vk: number): void {
    if (this.waiting) this.waiting.push([kind, vk]);
    else this.mod._pf_input(kind, vk, 0, 0, 0);
  }

  /** The keys held back behind a paste go out. */
  private goOn(): void {
    const keys = this.waiting ?? [];
    this.waiting = null;
    for (const [kind, vk] of keys) this.send(kind, vk);
  }

  /** The VK the host holds for the engine's `id`; a modifier's side is forgotten with it. */
  private side(id: number): number {
    const vk = this.sides.get(id) ?? id;
    this.sides.delete(id);
    return vk;
  }

  /** The host lets go of `vk`, if it holds it. A Meta release also lets go of the keys pressed
   *  under it that are still down: their own keyups never come on macOS. */
  private up(vk: number): void {
    if (!this.keys.delete(vk)) return;
    this.underMeta.delete(vk);
    this.send(KIND.KEY_UP, vk);
    if (!META.has(vk)) return;
    const under = [...this.underMeta];
    this.underMeta.clear();
    for (const k of under) this.feed(k, false, false);
  }

  /** A fired shortcut. `once` and `tap` run it; a key-like action's `down` and `up` have nothing
   *  to run here, since the page binds none. */
  private fire({ fire: [action, phase] }: { fire: [Action, string] }, device: Device): void {
    if (phase === "once" || phase === "tap") this.opts.onShortcut?.(action, device);
  }

  /** Let go of every key, button and pad the host holds. The next poll presses a pad's buttons
   *  that are still down again. */
  private release(): void {
    for (const o of this.kb.flush()) if ("lift" in o) for (const k of o.lift) this.up(this.side(k));
    for (const vk of this.keys) this.send(KIND.KEY_UP, vk);
    this.keys.clear();
    this.underMeta.clear();
    this.sides.clear();
    this.press(0);
    this.trackpad.reset();
    for (const [pad, p] of this.padState) {
      p.engine.flush();
      p.physical = p.host = 0;
      this.mod._pf_gamepad(pad, 0, 0, 0, 0, 0, 0, 0);
    }
  }

  /** Send what changed in `MouseEvent.buttons`. A second button pressed or released while one is
   *  held arrives as `pointermove`, never as its own down or up, so every event is compared. */
  private press(buttons: number): void {
    const changed = buttons ^ this.held;
    this.held = buttons;
    for (const [bit, index] of BUTTON_BITS) {
      if (changed & bit) {
        this.mod._pf_input(buttons & bit ? KIND.MOUSE_BUTTON_DOWN : KIND.MOUSE_BUTTON_UP, MOUSE_BUTTON[index]!, 0, 0, 0);
      }
    }
  }

  // --- pointer ---------------------------------------------------------------------------
  private pointer(e: PointerEvent, phase: "down" | "move" | "up"): void {
    if (e.pointerType === "touch") {
      this.touchActive = true;
      return this.touch(e, phase);
    }
    this.touchActive = false;
    e.preventDefault();
    if (phase === "down") {
      this.canvas.focus();
      // Unlocked, a release over the HUD or another overlay still comes here.
      if (!this.captured) {
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          // A pointer the browser no longer tracks: nothing to capture.
        }
      }
      // Pointer lock can only be taken from a gesture, so the first click in capture mode is
      // what arms it.
      if (this.opts.pointer === "capture" && !this.captured) this.lock();
    }
    // Locked, the cursor does not move and only the delta means anything; unlocked, the local
    // cursor maps onto the remote one, which is what a desktop wants — the pointer tracks on
    // hover, with no click needed.
    if (phase === "move") {
      if (this.captured) {
        this.motion.x += e.movementX;
        this.motion.y += e.movementY;
        const dx = Math.trunc(this.motion.x);
        const dy = Math.trunc(this.motion.y);
        if (dx || dy) {
          this.motion.x -= dx;
          this.motion.y -= dy;
          this.mod._pf_input(KIND.MOUSE_MOVE, 0, dx, dy, 0);
        }
      } else {
        const [x, y] = this.stream(e);
        this.mod._pf_input(KIND.MOUSE_MOVE_ABS, 0, x, y, this.extent());
      }
      return this.press(e.buttons);
    }
    // Put the pointer where the click is before the click lands — but not while locked, where
    // there is no local position to speak of and sending one would teleport the remote cursor.
    if (!this.captured) {
      const [x, y] = this.stream(e);
      this.mod._pf_input(KIND.MOUSE_MOVE_ABS, 0, x, y, this.extent());
    }
    this.press(e.buttons);
  }

  private touch(e: PointerEvent, phase: "down" | "move" | "up"): void {
    e.preventDefault();
    if (this.opts.touchMode === "trackpad") {
      if (phase === "down") {
        // Pointer lock freezes clientX/clientY in browsers, stalling relative touch deltas.
        if (this.captured) document.exitPointerLock();
        this.canvas.focus();
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          // Ignore uncapturable synthetic pointers.
        }
        this.trackpad.down(e.pointerId, e.clientX, e.clientY, e.timeStamp);
      } else if (phase === "move") {
        const vh = this.canvas.clientHeight || window.innerHeight || 1;
        this.trackpad.move(e.pointerId, e.clientX, e.clientY, e.timeStamp, vh, window.devicePixelRatio || 1);
      } else if (e.type === "pointercancel") {
        this.trackpad.cancel(e.pointerId);
      } else {
        this.trackpad.up(e.pointerId, e.timeStamp);
      }
      return;
    }
    let slot = this.touches.get(e.pointerId);
    if (slot === undefined) {
      if (phase !== "down") return;
      slot = 0;
      while ([...this.touches.values()].includes(slot)) slot++;
      this.touches.set(e.pointerId, slot);
    }
    if (phase === "up") {
      this.touches.delete(e.pointerId);
      this.mod._pf_input(KIND.TOUCH_UP, slot, 0, 0, 0);
      return;
    }
    const [x, y] = this.stream(e);
    this.mod._pf_input(phase === "down" ? KIND.TOUCH_DOWN : KIND.TOUCH_MOVE, slot, x, y, this.extent());
  }

  private scroll(e: WheelEvent): void {
    e.preventDefault();
    // Pixels, lines or pages, in that order of `deltaMode`; each to notches. 100 px and 3
    // lines are what a notch is in the engines that report those units.
    const notch = (e.deltaMode === 0 ? 100 : e.deltaMode === 1 ? 3 : 1) * (this.opts.invertScroll ? -1 : 1);
    // The wire's vertical is up-positive (core `input::scroll`); a browser's `deltaY` is down-positive.
    this.wheel.y -= (e.deltaY / notch) * WHEEL_NOTCH;
    this.wheel.x += (e.deltaX / notch) * WHEEL_NOTCH;
    const vy = Math.trunc(this.wheel.y);
    if (vy) {
      this.wheel.y -= vy;
      this.mod._pf_input(KIND.MOUSE_SCROLL, 0, vy, 0, 0);
    }
    const vx = Math.trunc(this.wheel.x);
    if (vx) {
      this.wheel.x -= vx;
      this.mod._pf_input(KIND.MOUSE_SCROLL, 1, vx, 0, 0);
    }
  }

  /** Where on the stream a pointer is, in the stream's own pixels. The picture is fitted inside
   *  the element (`object-fit: contain`), so the bars map to the nearest edge. */
  private stream(e: PointerEvent): [number, number] {
    const r = this.canvas.getBoundingClientRect();
    const { streamWidth: sw, streamHeight: sh } = this.opts;
    const cw = this.canvas.width || sw;
    const ch = this.canvas.height || sh;
    const scale = Math.min(r.width / cw, r.height / ch) || 1;
    const left = r.left + (r.width - cw * scale) / 2;
    const top = r.top + (r.height - ch * scale) / 2;
    const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
    const x = clamp(((e.clientX - left) / (cw * scale)) * sw, sw - 1);
    const y = clamp(((e.clientY - top) / (ch * scale)) * sh, sh - 1);
    return [Math.round(x), Math.round(y)];
  }

  /** `(width << 16) | height`, the absolute-position reference the wire carries. */
  private extent(): number {
    return (((this.opts.streamWidth & 0xffff) << 16) | (this.opts.streamHeight & 0xffff)) >>> 0;
  }

  // --- gamepads --------------------------------------------------------------------------
  /** Only a standard-mapping pad is forwarded: its button indices are the only ones this reads,
   *  and any other layout would press the wrong buttons on the host. */
  private arrive(g: Gamepad): void {
    if (this.padState.has(g.index) || g.mapping !== "standard") return;
    this.padState.set(g.index, { engine: new Engine(this.opts.shortcuts?.bindings ?? [], "pad"), physical: 0, host: 0 });
    this.mod._pf_gamepad_arrival(g.index, padByte(this.mod, padKind(g.id)));
  }

  /** The host drops a removed pad whole, so nothing its shortcuts held needs lifting. */
  private leave(index: number): void {
    if (!this.padState.delete(index)) return;
    this.mod._pf_gamepad_remove(index);
  }

  private on<K extends keyof WindowEventMap>(
    target: Window,
    type: K,
    fn: (e: WindowEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ): void;
  private on<K extends keyof DocumentEventMap>(
    target: Document,
    type: K,
    fn: (e: DocumentEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ): void;
  private on<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ): void;
  private on(target: EventTarget, type: string, fn: (e: never) => void, opts?: AddEventListenerOptions): void {
    target.addEventListener(type, fn as EventListener, opts);
    this.off.push(() => target.removeEventListener(type, fn as EventListener, opts));
  }
}

/**
 * The kind the host builds a pad as, by core's name for it (`GamepadPref::as_str`), by the rules
 * the native clients use: the vendor and product where the browser gives them (Chromium and
 * Firefox put them in the id), first from `OWN_KIND`, else the name (Safari gives only that).
 * Unknown pads get Xbox 360, which every game reads.
 */
export function padKind(id: string): string {
  const ids = /Vendor: ([0-9a-f]{4}) Product: ([0-9a-f]{4})/i.exec(id) ?? /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id);
  const vid = ids ? parseInt(ids[1]!, 16) : -1;
  const pid = ids ? parseInt(ids[2]!, 16) : -1;
  const own = OWN_KIND.get(vid * 0x1_0000 + pid);
  if (own) return own;
  const name = id.toLowerCase();
  if ((vid === 0x054c && pid === 0x0df2) || name.includes("dualsense edge")) return "dualsenseedge";
  if ((vid === 0x054c && pid === 0x0ce6) || name.includes("dualsense")) return "dualsense";
  if ((vid === 0x054c && [0x05c4, 0x09cc, 0x0ba0].includes(pid)) || name.includes("dualshock")) return "dualshock4";
  if (vid === 0x28de && pid === 0x1205) return "steamdeck";
  if (vid === 0x28de && [0x1102, 0x1142, 0x1105, 0x1106].includes(pid)) return "steamcontroller";
  if ((vid === 0x057e && [0x2009, 0x200e].includes(pid)) || name.includes("pro controller")) return "switchpro";
  if (vid === 0x045e ? ![0x028e, 0x028f, 0x0719].includes(pid) : name.includes("xbox") && !name.includes("360")) {
    return "xboxone";
  }
  return "xbox360";
}

/** Pads of a kind of their own that the rules in `padKind` would miss, by vendor and product id
 *  (`0xVVVV_PPPP`), as `pad-usb-id-vectors.json` declares them. */
const OWN_KIND = new Map<number, string>([
  // Xbox Elite: Series 1, Series 2 over USB, Bluetooth and BLE.
  [0x045e_02e3, "xboxelite"],
  [0x045e_0b00, "xboxelite"],
  [0x045e_0b05, "xboxelite"],
  [0x045e_0b22, "xboxelite"],
  // 8BitDo in its own mode; its X-input mode, 310B, stays Xbox 360.
  [0x2dc8_6012, "8bitdoultimate2"],
  [0x2dc8_6003, "8bitdopro2"],
  [0x2dc8_6006, "8bitdopro2"],
  [0x2dc8_6009, "8bitdopro3"],
  // HORIPAD for Steam.
  [0x0f0d_0196, "horipadsteam"],
  [0x0f0d_01ab, "horipadsteam"],
  // Steam Controller 2, wired and on BLE, then its two Puck dongles.
  [0x28de_1302, "steamcontroller2"],
  [0x28de_1303, "steamcontroller2"],
  [0x28de_1304, "steamcontroller2puck"],
  [0x28de_1305, "steamcontroller2puck"],
  // Nintendo: a Joy-Con pair, the Switch 2 Pro and GameCube controllers. The Joy-Con charging
  // grip, 200E, is left to the rules in `padKind`.
  [0x057e_2008, "joyconpair"],
  [0x057e_2068, "joyconpair"],
  [0x057e_2069, "switch2pro"],
  [0x057e_2073, "switch2gamecube"],
]);

/** The wire byte core gives the pad kind `name`, which `_pf_gamepad_arrival` and the console's
 *  `pref` take; Xbox 360 for a name core does not know. */
export function padByte(mod: PunktfunkModule, name: string): number {
  const p = mod.stringToNewUTF8(name);
  try {
    return mod._pf_pad_kind(p, new TextEncoder().encode(name).length);
  } finally {
    mod._free(p);
  }
}

/** The slice of `GamepadHapticActuator` this uses; `effects` is not in every DOM lib yet. */
interface Actuator {
  readonly effects?: readonly string[];
  playEffect(type: string, params: Record<string, number>): Promise<unknown>;
  reset?(): Promise<unknown>;
}

/**
 * Play one rumble command from core's policy on the pad the host names. The wire's pad number is
 * the `Gamepad.index` the page forwards. Levels are the wire's 0–65535; `ms` is how long the level
 * holds, and `0` is a stop. A pad without an actuator (Firefox, most pads on Safari) stays still.
 */
export function playRumble(
  pads: readonly (Gamepad | null)[],
  pad: number,
  low: number,
  high: number,
  lt: number,
  rt: number,
  ms: number,
): void {
  const actuator = (pads[pad] as { vibrationActuator?: Actuator | null } | null | undefined)?.vibrationActuator;
  if (!actuator) return;
  if (ms === 0) {
    void actuator.reset?.().catch(() => {});
    return;
  }
  const level = (v: number) => v / 0xffff;
  // Trigger motors only where the browser drives them (Chromium, Xbox pads on Windows).
  const triggers = (lt > 0 || rt > 0) && (actuator.effects?.includes("trigger-rumble") ?? false);
  // The low-frequency motor is the strong one.
  void actuator
    .playEffect(triggers ? "trigger-rumble" : "dual-rumble", {
      duration: ms,
      strongMagnitude: level(low),
      weakMagnitude: level(high),
      ...(triggers ? { leftTrigger: level(lt), rightTrigger: level(rt) } : {}),
    })
    .catch(() => {});
}

/**
 * Plays the console's haptic cues on a pad's two motors. Each `playEffect` ends the one before
 * it, so a cue's steps are started one by one at their times, and a new cue drops the steps of
 * the old one that are still to come. A pad without an actuator stays still.
 */
export class FeelPlayer {
  private timers: ReturnType<typeof setTimeout>[] = [];

  play(pad: Gamepad | null | undefined, motors: ConsoleFeel["motors"]): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    const actuator = (pad as { vibrationActuator?: Actuator | null } | null | undefined)?.vibrationActuator;
    if (!actuator) return;
    for (const step of motors) {
      const start = () =>
        void actuator
          .playEffect("dual-rumble", { duration: step.ms, strongMagnitude: step.low, weakMagnitude: step.high })
          .catch(() => {});
      if (step.at === 0) start();
      else this.timers.push(setTimeout(start, step.at));
    }
  }
}
