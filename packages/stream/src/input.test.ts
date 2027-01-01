// The page's shortcuts on a pad and the keyboard, through the engine `shortcuts.test.ts` pins.
// Rumble plays on the pad the host names, through the actuator the browser offers.
//
// `InputPipe` uses constructor parameter properties, so `npm test` runs node with
// `--experimental-transform-types` rather than plain type stripping.

import { test } from "node:test";
import assert from "node:assert/strict";
import { FeelPlayer, InputPipe, pasteSource, place, playRumble } from "./input.ts";
import { defaults } from "./shortcuts.ts";

/** A standard-mapping pad with these button indices held. */
const pad = (...held: number[]): Gamepad =>
  ({
    index: 0,
    id: "",
    mapping: "standard",
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: held.includes(i), value: held.includes(i) ? 1 : 0 })),
    axes: [0, 0, 0, 0],
  }) as unknown as Gamepad;

/** What `padByte` calls to hand a pad's kind over. */
const PAD_KIND = { stringToNewUTF8: () => 0, _free: () => {}, _pf_pad_kind: () => 1 };

/** Standard indices: A, LB, RB, Back, Start. */
const A = 0, LB = 4, RB = 5, SELECT = 8, START = 9;
const WEB = defaults("web", false, "");

test("Select + A opens the menu; the exit chord releases input, or held ends the stream", () => {
  const fired: string[] = [];
  const sent: number[] = [];
  const mod = { _pf_gamepad: (_pad: number, buttons: number) => sent.push(buttons), _pf_gamepad_arrival: () => {}, ...PAD_KIND };
  const pipe = new InputPipe(mod as never, {} as HTMLCanvasElement, {
    streamWidth: 1920,
    streamHeight: 1080,
    pointer: "absolute",
    deadzone: 0.05,
    shortcuts: WEB,
    onShortcut: (action, device) => fired.push(`${action}:${device}`),
  });
  let now = 1000;
  let g = pad();
  const realNow = performance.now;
  performance.now = () => now;
  Object.defineProperty(navigator, "getGamepads", { value: () => [g], configurable: true });
  (pipe as unknown as { arrive(g: Gamepad): void }).arrive(g);
  const frame = (ms: number, ...held: number[]) => {
    g = pad(...held);
    pipe.poll();
    now += ms;
  };
  try {
    frame(16, SELECT);
    frame(16, SELECT, A);
    assert.deepEqual(fired, ["ring:pad"]);
    assert.equal(sent[0], 0x20, "Select alone is the game's");
    assert.ok(sent.at(-1) === 0 && !sent.some((b) => b & 0x1000), "Select lifted when A completes the chord; A never sent");
    frame(16);

    fired.length = sent.length = 0;
    frame(16, LB);
    frame(16, LB, RB);
    frame(16, LB, RB, START);
    frame(300, LB, RB, START, SELECT);
    assert.deepEqual(fired, [], "the hold is armed");
    frame(16);
    assert.deepEqual(fired, ["release_input:pad"], "released before 1 s: the press stage");
    assert.ok(!sent.some((b) => b & 0x20) && sent.at(-1) === 0, "Select never sent, the rest lifted");

    fired.length = 0;
    frame(16, LB, RB, START, SELECT);
    frame(1000, LB, RB, START, SELECT);
    frame(16, LB, RB, START, SELECT);
    frame(16);
    assert.deepEqual(fired, ["end_stream:pad"], "held 1 s: End stream, and nothing at release");
  } finally {
    performance.now = realNow;
    delete (navigator as { getGamepads?: unknown }).getGamepads;
  }
});

/** A pad whose actuator records what it was asked to play. */
const rumblePad = (effects?: string[]) => {
  const calls: unknown[] = [];
  const actuator = {
    ...(effects ? { effects } : {}),
    playEffect: (type: string, params: Record<string, number>) => (calls.push([type, params]), Promise.resolve()),
    reset: () => (calls.push("reset"), Promise.resolve()),
  };
  return { pad: { vibrationActuator: actuator } as unknown as Gamepad, calls };
};

test("rumble plays on the pad the host names, strong on the low motor", () => {
  const a = rumblePad();
  const b = rumblePad();
  playRumble([a.pad, b.pad], 1, 0xffff, 0, 0, 0, 800);
  assert.deepEqual(a.calls, []);
  assert.deepEqual(b.calls, [["dual-rumble", { duration: 800, strongMagnitude: 1, weakMagnitude: 0 }]]);
});

test("a stop resets the actuator", () => {
  const a = rumblePad();
  playRumble([a.pad], 0, 0, 0, 0, 0, 0);
  assert.deepEqual(a.calls, ["reset"]);
});

test("trigger levels play only where the browser offers trigger rumble", () => {
  const plain = rumblePad(["dual-rumble"]);
  playRumble([plain.pad], 0, 0, 0, 0xffff, 0, 400);
  assert.equal((plain.calls[0] as [string])[0], "dual-rumble");
  const xbox = rumblePad(["dual-rumble", "trigger-rumble"]);
  playRumble([xbox.pad], 0, 0, 0, 0xffff, 0, 400);
  assert.deepEqual(xbox.calls, [
    ["trigger-rumble", { duration: 400, strongMagnitude: 0, weakMagnitude: 0, leftTrigger: 1, rightTrigger: 0 }],
  ]);
});

test("a pad without an actuator, or no pad at all, is left alone", () => {
  assert.doesNotThrow(() => playRumble([{} as Gamepad, null], 0, 0xffff, 0, 0, 0, 400));
  assert.doesNotThrow(() => playRumble([], 3, 0xffff, 0, 0, 0, 400));
});

test("locked motion smaller than a count adds up instead of vanishing", () => {
  const sent: [number, number][] = [];
  const mod = { _pf_input: (_kind: number, _code: number, x: number, y: number) => sent.push([x, y]) };
  const canvas = { focus() {} } as HTMLCanvasElement;
  const pipe = new InputPipe(mod as never, canvas, { streamWidth: 1920, streamHeight: 1080, pointer: "capture", deadzone: 0.05 });
  const doc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { pointerLockElement: canvas };
  const move = (movementX: number, movementY: number) =>
    (pipe as unknown as { pointer(e: unknown, phase: string): void }).pointer(
      { pointerType: "mouse", buttons: 0, movementX, movementY, preventDefault() {} },
      "move",
    );
  try {
    // One count at a time on a display scaled 200 %: half a pixel an event.
    for (let i = 0; i < 8; i++) move(0.5, -0.5);
    const total = sent.reduce(([x, y], [dx, dy]) => [x + dx, y + dy], [0, 0]);
    assert.deepEqual(total, [4, -4]);
    assert.ok(sent.every(([dx, dy]) => Number.isInteger(dx) && Number.isInteger(dy)));
  } finally {
    (globalThis as { document?: unknown }).document = doc;
  }
});

test("a second mouse button held with the first is pressed and released", () => {
  const sent: string[] = [];
  const mod = { _pf_input: (kind: number, code: number) => sent.push(`${kind}:${code}`) };
  const canvas = { focus() {} } as HTMLCanvasElement;
  const pipe = new InputPipe(mod as never, canvas, { streamWidth: 1920, streamHeight: 1080, pointer: "capture", deadzone: 0.05 });
  const doc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { pointerLockElement: canvas };
  const pointer = (phase: "down" | "move" | "up", buttons: number) =>
    (pipe as unknown as { pointer(e: unknown, phase: string): void }).pointer(
      { pointerType: "mouse", buttons, movementX: 0, movementY: 0, preventDefault() {} },
      phase,
    );
  try {
    // Left down, right down, left up, right up: the browser sends the middle two as moves.
    pointer("down", 1);
    pointer("move", 3);
    pointer("move", 2);
    pointer("up", 0);
    assert.deepEqual(sent, ["4:1", "4:3", "5:1", "5:3"]);
  } finally {
    (globalThis as { document?: unknown }).document = doc;
  }
});

test("the lock is plain; raw asks for the mouse's own counts and falls back only when unsupported", async () => {
  const lockWith = async (rawMouse: boolean, refusal?: string) => {
    const asked: unknown[] = [];
    const canvas = {
      requestPointerLock(options?: PointerLockOptions) {
        asked.push(options);
        return refusal && options ? Promise.reject(new DOMException("refused", refusal)) : Promise.resolve();
      },
    } as HTMLCanvasElement;
    const pipe = new InputPipe({} as never, canvas, { streamWidth: 1920, streamHeight: 1080, pointer: "capture", deadzone: 0.05, rawMouse });
    const doc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { pointerLockElement: null };
    try {
      pipe.capture(true);
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      (globalThis as { document?: unknown }).document = doc;
    }
    return asked;
  };
  assert.deepEqual(await lockWith(false), [undefined], "the OS pointer's travel unless asked");
  assert.deepEqual(await lockWith(true), [{ unadjustedMovement: true }]);
  assert.deepEqual(await lockWith(true, "NotSupportedError"), [{ unadjustedMovement: true }, undefined]);
  assert.deepEqual(await lockWith(true, "SecurityError"), [{ unadjustedMovement: true }], "no gesture, no second try");
});

test("a browser without pointer lock takes the click as absolute input", () => {
  const sent: string[] = [];
  const mod = { _pf_input: (kind: number, code: number) => sent.push(`${kind}:${code}`) };
  const canvas = {
    focus() {},
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
  } as unknown as HTMLCanvasElement;
  const pipe = new InputPipe(mod as never, canvas, { streamWidth: 1920, streamHeight: 1080, pointer: "capture", deadzone: 0.05 });
  const doc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { pointerLockElement: null };
  try {
    assert.doesNotThrow(() => pipe.capture(true));
    (pipe as unknown as { pointer(e: unknown, phase: string): void }).pointer(
      { pointerType: "mouse", pointerId: 1, clientX: 0, clientY: 0, buttons: 1, preventDefault() {} },
      "down",
    );
    assert.deepEqual(sent, ["3:0", "4:1"]);
  } finally {
    (globalThis as { document?: unknown }).document = doc;
  }
});

test("side buttons on the picture do not leave the page while attached", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = g.document;
  const canvas = Object.assign(new EventTarget(), { style: {}, focus() {} });
  g.window = new EventTarget();
  g.document = Object.assign(new EventTarget(), { pointerLockElement: null });
  Object.defineProperty(navigator, "getGamepads", { value: () => [], configurable: true });
  const pipe = new InputPipe({} as never, canvas as unknown as HTMLCanvasElement, {
    streamWidth: 1920,
    streamHeight: 1080,
    pointer: "absolute",
    deadzone: 0.05,
  });
  const prevented = (type: string, button: number) => {
    const e = Object.assign(new Event(type, { cancelable: true }), { button });
    canvas.dispatchEvent(e);
    return e.defaultPrevented;
  };
  try {
    pipe.attach();
    for (const type of ["mouseup", "auxclick"]) {
      assert.deepEqual([0, 1, 2, 3, 4].map((b) => prevented(type, b)), [false, false, false, true, true], type);
    }
    pipe.detach();
    assert.equal(prevented("mouseup", 3), false);
    assert.equal(prevented("auxclick", 4), false);
  } finally {
    delete g.window;
    g.document = saved;
    delete (navigator as { getGamepads?: unknown }).getGamepads;
  }
});

test("a wheel turned down scrolls down: the wire is up-positive, the browser down-positive", () => {
  const sent: Array<[number, number, number]> = [];
  const mod = { _pf_input: (kind: number, code: number, x: number) => sent.push([kind, code, x]) };
  const pipe = new InputPipe(mod as never, {} as HTMLCanvasElement, { streamWidth: 1920, streamHeight: 1080, pointer: "absolute", deadzone: 0.05 });
  const wheel = (deltaX: number, deltaY: number) =>
    (pipe as unknown as { scroll(e: unknown): void }).scroll({ deltaMode: 0, deltaX, deltaY, preventDefault() {} });
  wheel(0, 100);
  wheel(100, 0);
  assert.deepEqual(sent, [
    [6, 0, -120],
    [6, 1, 120],
  ]);
});

/** A pipe on the page's default shortcuts whose sends are recorded as `kind:code`, what fired,
 *  and a key event aimed at `target`. */
const keyPipe = () => {
  const sent: string[] = [];
  const fired: string[] = [];
  const mod = {
    _pf_input: (kind: number, code: number) => sent.push(`${kind}:${code}`),
    _pf_gamepad: (pad: number, ...rest: number[]) => sent.push(`pad${pad}:${rest.join(",")}`),
    _pf_gamepad_arrival: () => {},
    ...PAD_KIND,
  };
  const pipe = new InputPipe(mod as never, {} as HTMLCanvasElement, {
    streamWidth: 1920,
    streamHeight: 1080,
    pointer: "absolute",
    deadzone: 0.05,
    shortcuts: WEB,
    onShortcut: (action) => fired.push(action),
  });
  const key = (code: string, down: boolean, target: unknown, mods: Partial<KeyboardEvent> = {}) => {
    let prevented = false;
    (pipe as unknown as { key(e: unknown, down: boolean): void }).key(
      { code, target, repeat: false, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods, preventDefault: () => (prevented = true) },
      down,
    );
    return prevented;
  };
  return { sent, fired, pipe, key };
};

const PICTURE = { tagName: "CANVAS", closest: () => null };
const IN_MENU = { tagName: "BUTTON", closest: () => ({}) };
const CHORD = { ctrlKey: true, altKey: true, shiftKey: true };

test("a key chord fires on its key and lifts the modifiers; the rest of it stays with the menu", () => {
  const { sent, fired, key } = keyPipe();
  // Ctrl+Alt+Shift+O opens the menu, which takes focus before the keys come up.
  key("ControlLeft", true, PICTURE, { ctrlKey: true });
  key("AltLeft", true, PICTURE, { ctrlKey: true, altKey: true });
  key("ShiftLeft", true, PICTURE, CHORD);
  key("KeyO", true, PICTURE, CHORD);
  assert.deepEqual(fired, ["ring"]);
  assert.deepEqual(sent, ["0:162", "0:164", "0:160", "1:162", "1:164", "1:160"], "O never sent, each side lifted");
  assert.equal(key("KeyO", false, IN_MENU, CHORD), false, "never sent, so the menu keeps it");
  assert.equal(key("ShiftLeft", false, IN_MENU, { ctrlKey: true, altKey: true }), false, "the menu's event keeps its default");
  key("AltLeft", false, IN_MENU, { ctrlKey: true });
  key("ControlLeft", false, IN_MENU);
  assert.equal(sent.length, 6, "the chord's releases are dropped");

  // Right Ctrl and Alt, then F11 alone, then Alt+Enter: each fires, nothing of it repeats.
  sent.length = fired.length = 0;
  key("F11", true, PICTURE);
  key("F11", true, PICTURE, { repeat: true });
  key("F11", false, PICTURE);
  key("AltRight", true, PICTURE, { altKey: true });
  key("Enter", true, PICTURE, { altKey: true });
  key("Enter", false, PICTURE, { altKey: true });
  key("AltRight", false, PICTURE);
  assert.deepEqual(fired, ["fullscreen", "fullscreen"]);
  assert.deepEqual(sent, ["0:165", "1:165"]);

  sent.length = 0;
  key("KeyW", true, IN_MENU);
  key("KeyW", false, IN_MENU);
  assert.deepEqual(sent, [], "a key that went down in the menu stays there");

  // S held, then released with the chord's modifiers down: the release is not the stats chord.
  key("KeyS", true, PICTURE);
  assert.equal(key("KeyS", false, PICTURE, CHORD), true);
  assert.deepEqual(sent, ["0:83", "1:83"]);
});

test("Keypad Enter goes out as the keypad's key, which every host maps back to Keypad Enter", () => {
  const { sent, key } = keyPipe();
  key("NumpadEnter", true, PICTURE);
  key("NumpadEnter", false, PICTURE);
  key("Enter", true, PICTURE);
  key("Enter", false, PICTURE);
  assert.deepEqual(sent, ["0:108", "1:108", "0:13", "1:13"], "VK_SEPARATOR, then VK_RETURN");
});

test("Meta's release lets go of the keys pressed under it, not those held before it", () => {
  const { sent, key } = keyPipe();
  key("KeyW", true, PICTURE);
  key("MetaLeft", true, PICTURE, { metaKey: true });
  key("KeyV", true, PICTURE, { metaKey: true });
  key("KeyV", false, PICTURE, { metaKey: true });
  // macOS sends no keyup for C while Cmd is down.
  key("KeyC", true, PICTURE, { metaKey: true });
  key("MetaLeft", false, PICTURE);
  assert.deepEqual(sent, ["0:87", "0:91", "0:86", "1:86", "0:67", "1:91", "1:67"]);
  sent.length = 0;
  key("KeyW", false, PICTURE);
  assert.deepEqual(sent, ["1:87"]);
});

test("detaching lets go of what the host holds", () => {
  const { sent, pipe, key } = keyPipe();
  key("KeyA", true, PICTURE);
  // A finger on the picture, in touch slot 0.
  (pipe as unknown as { touches: Map<number, number> }).touches.set(7, 0);
  const doc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { pointerLockElement: null };
  try {
    pipe.detach();
  } finally {
    (globalThis as { document?: unknown }).document = doc;
  }
  assert.deepEqual(sent, ["0:65", "1:65", "11:0"]);
});

test("a lost focus lets go of keys and pads", () => {
  const { sent, pipe, key } = keyPipe();
  const internals = pipe as unknown as { arrive(g: unknown): void; release(): void };
  internals.arrive({ index: 2, mapping: "standard", id: "" });
  key("KeyA", true, PICTURE);
  internals.release();
  assert.deepEqual(sent, ["0:65", "1:65", "pad2:0,0,0,0,0,0,0"]);
});

const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** Run `f` as a page that reports `ua`; Node's own `userAgent` comes back after. */
const withUA = (ua: string, f: () => void) => {
  Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
  try {
    f();
  } finally {
    delete (navigator as { userAgent?: unknown }).userAgent;
  }
};

/** A key event that reports the Caps Lock state `on`, as the browser does. */
const caps = (on: boolean): Partial<KeyboardEvent> => ({ getModifierState: (k: string) => k === "CapsLock" && on });

const TAP = ["0:20", "1:20"];

test("on Apple platforms Caps Lock is one tap per toggle when the browser reports one edge per toggle", () => {
  withUA(MAC, () => {
    const { sent, key } = keyPipe();
    key("CapsLock", true, PICTURE, caps(true));
    assert.deepEqual(sent, TAP, "turned on: one tap, nothing left down");
    key("CapsLock", false, PICTURE, caps(false));
    assert.deepEqual(sent, [...TAP, ...TAP], "turned off: one tap");
  });
});

test("on Apple platforms Caps Lock is one tap per press when the browser reports a down and an up", () => {
  withUA(MAC, () => {
    const { sent, key } = keyPipe();
    key("CapsLock", true, PICTURE, caps(true));
    assert.deepEqual(sent, TAP, "the tap is whole at the down, nothing is held for the press");
    key("CapsLock", false, PICTURE, caps(true));
    key("CapsLock", true, PICTURE, caps(false));
    key("CapsLock", false, PICTURE, caps(false));
    assert.deepEqual(sent, [...TAP, ...TAP]);
  });
});

test("on Apple platforms a Caps Lock that is on does not stop a chord", () => {
  withUA(MAC, () => {
    const { fired, key } = keyPipe();
    key("CapsLock", true, PICTURE, caps(true));
    key("ControlLeft", true, PICTURE, { ctrlKey: true });
    key("AltLeft", true, PICTURE, { ctrlKey: true, altKey: true });
    key("ShiftLeft", true, PICTURE, CHORD);
    key("KeyO", true, PICTURE, CHORD);
    assert.deepEqual(fired, ["ring"]);
  });
});

test("on Apple platforms a toggle the host missed is not sent, and a later press compares against the host's lock", () => {
  withUA(MAC, () => {
    const { sent, pipe, key } = keyPipe();
    key("CapsLock", true, PICTURE, caps(true));
    assert.deepEqual(sent, TAP, "the host's lock is on");
    // Off in the menu: nothing is sent, so the host stays on. A blur changes nothing either.
    key("CapsLock", true, IN_MENU, caps(false));
    key("CapsLock", false, IN_MENU, caps(false));
    (pipe as unknown as { release(): void }).release();
    assert.deepEqual(sent, TAP);
    // On again: the host already holds on.
    key("CapsLock", true, PICTURE, caps(true));
    assert.deepEqual(sent, TAP, "the state the host holds is not sent again");
    key("CapsLock", true, PICTURE, caps(false));
    assert.deepEqual(sent, [...TAP, ...TAP]);
  });
});

test("a Caps Lock event on a browser without getModifierState keeps its edges on Apple platforms", () => {
  withUA(MAC, () => {
    const { sent, key } = keyPipe();
    key("CapsLock", true, PICTURE);
    assert.deepEqual(sent, ["0:20"]);
    key("CapsLock", false, PICTURE);
    assert.deepEqual(sent, ["0:20", "1:20"]);
  });
});

test("off Apple platforms Caps Lock keeps its edges whatever the lock reports", () => {
  withUA(WINDOWS, () => {
    const { sent, key } = keyPipe();
    key("CapsLock", true, PICTURE, caps(true));
    assert.deepEqual(sent, ["0:20"]);
    key("CapsLock", false, PICTURE, caps(true));
    assert.deepEqual(sent, ["0:20", "1:20"]);
    key("CapsLock", true, PICTURE, caps(false));
    key("CapsLock", false, PICTURE, caps(false));
    assert.deepEqual(sent, ["0:20", "1:20", "0:20", "1:20"]);
  });
});

const ON_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const SAFARI = `${ON_MAC} Version/27.0 Safari/605.1.15`;
const CHROME = `${ON_MAC} Chrome/140.0.0.0 Safari/537.36`;

/** Run `f` in a browser with this user agent and touch screen. */
function inBrowser(userAgent: string, maxTouchPoints: number, f: () => void): void {
  const real = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  Object.defineProperty(globalThis, "navigator", { value: { userAgent, maxTouchPoints }, configurable: true });
  try {
    f();
  } finally {
    Object.defineProperty(globalThis, "navigator", real);
  }
}

const press = (code: string, key: string, held = {}) =>
  ({ code, key, ctrlKey: false, altKey: false, metaKey: false, repeat: false, ...held });

test("Safari's two ISO keys are read at the place they are in", () => {
  const L1 = "Backquote", LZ = "IntlBackslash";
  // [touch points, the keys pressed in turn as code and character, the last one's place]
  const rows: [number, [string, string][], string][] = [
    [0, [[L1, "`"]], L1], // US
    [0, [[L1, "<"]], LZ], // German, Italian, French
    [0, [[LZ, "^"]], L1],
    [0, [[LZ, "Dead"]], L1], // the German ^ is a dead key
    [0, [[LZ, "\\"]], L1], // Italian Pro, left of 1
    [0, [[L1, "\\"]], LZ], // Czech, left of Z
    [0, [[L1, "`"], [LZ, "§"]], LZ], // British keeps its codes
    [0, [[L1, "<"], [LZ, "§"]], L1], // Swedish
    [5, [[L1, "<"]], LZ], // an iPad with Apple's ISO keyboard
    [5, [[LZ, "<"]], LZ], // and with a PC's
    [5, [[LZ, "<"], [L1, "\\"]], L1],
  ];
  for (const [touch, presses, want] of rows) {
    inBrowser(SAFARI, touch, () => {
      place(press("Backquote", "`"));
      let at = "";
      for (const [code, key] of presses) at = place(press(code, key));
      assert.equal(at, want, JSON.stringify(presses));
    });
  }
  inBrowser(SAFARI, 0, () => {
    place(press(L1, "<"));
    assert.equal(place(press(L1, "≤", { altKey: true })), LZ, "Option changes the character, not the keyboard");
  });
  inBrowser(CHROME, 0, () => assert.equal(place(press(LZ, "<")), LZ, "Chrome has put them right"));
});

test("an ISO key goes up where it went down, and a Japanese key reaches the host", () => {
  const sent: string[] = [];
  const mod = { _pf_input: (kind: number, vk: number) => sent.push(`${kind ? "-" : "+"}${vk.toString(16)}`) };
  const pipe = new InputPipe(mod as never, {} as HTMLCanvasElement, {
    streamWidth: 1920, streamHeight: 1080, pointer: "absolute", deadzone: 0.05, shortcuts: WEB,
  } as never);
  const key = (e: object, down: boolean) =>
    (pipe as unknown as { key(e: object, down: boolean): void }).key({ target: null, preventDefault() {}, ...e }, down);
  inBrowser(SAFARI, 0, () => {
    place(press("Backquote", "`"));
    key(press("Backquote", "<"), true);
    key(press("Backquote", "`"), false); // the layout changed while it was held
    key(press("IntlBackslash", "^"), true);
    key(press("IntlBackslash", "^"), false);
    key(press("IntlRo", "ろ"), true);
    key(press("IntlRo", "ろ"), false);
  });
  assert.deepEqual(sent, ["+e2", "-e2", "+c0", "-c0", "+c1", "-c1"]);
});

test("a cue plays its first step at once and a new cue drops the steps still to come", async () => {
  const a = rumblePad();
  const player = new FeelPlayer();
  player.play(a.pad, [
    { at: 0, ms: 30, low: 0.5, high: 0 },
    { at: 5, ms: 30, low: 0, high: 0.25 },
  ]);
  assert.deepEqual(a.calls, [["dual-rumble", { duration: 30, strongMagnitude: 0.5, weakMagnitude: 0 }]]);
  player.play(a.pad, [
    { at: 0, ms: 20, low: 0, high: 1 },
    { at: 5, ms: 40, low: 1, high: 0 },
  ]);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(a.calls.slice(1), [
    ["dual-rumble", { duration: 20, strongMagnitude: 0, weakMagnitude: 1 }],
    ["dual-rumble", { duration: 40, strongMagnitude: 1, weakMagnitude: 0 }],
  ]);
  assert.doesNotThrow(() => player.play(null, [{ at: 0, ms: 20, low: 1, high: 1 }]));
});

test("keys typed behind a paste reach the host after it, in order", async () => {
  const { sent, pipe, key } = keyPipe();
  const asked: string[] = [];
  let ready: Promise<void> | null = null;
  pipe.tune({ onPaste: (source) => (asked.push(source), ready) });
  const ctrl = { ctrlKey: true, key: "v" };
  const paste = () => {
    key("ControlLeft", true, PICTURE, { ctrlKey: true });
    return key("KeyV", true, PICTURE, ctrl);
  };

  assert.equal(paste(), true, "nothing to wait for: the page keeps the key");
  assert.deepEqual(sent, ["0:162", "0:86"]);
  key("KeyV", false, PICTURE, ctrl);
  key("ControlLeft", false, PICTURE);

  sent.length = 0;
  let done = () => {};
  ready = new Promise((r) => (done = r));
  assert.equal(paste(), false, "the browser pastes, for the event it sends");
  key("KeyV", false, PICTURE, ctrl);
  key("ControlLeft", false, PICTURE);
  key("Enter", true, PICTURE);
  assert.deepEqual(sent, ["0:162"]);
  done();
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(sent, ["0:162", "0:86", "1:86", "1:162", "0:13"]);
  assert.deepEqual(asked, ["event", "event"]);
});

test("a paste shortcut is the browser's own, or has to read", () => {
  const press = (code: string, k: string, ...mods: string[]) =>
    pasteSource({ code, key: k, altKey: false, ctrlKey: false, shiftKey: false, metaKey: false, ...Object.fromEntries(mods.map((m) => [m, true])) } as unknown as KeyboardEvent);
  withUA(WINDOWS, () => {
    assert.equal(press("KeyV", "v", "ctrlKey"), "event");
    assert.equal(press("KeyV", "V", "ctrlKey", "shiftKey"), "event");
    assert.equal(press("Insert", "Insert", "shiftKey"), "event");
    assert.equal(press("KeyV", "v", "metaKey"), "read");
    assert.equal(press("KeyV", "м", "ctrlKey"), "event", "a layout with no v of its own");
    assert.equal(press("KeyV", "k", "ctrlKey"), undefined, "Dvorak: that key is k");
    assert.equal(press("KeyV", "v"), undefined);
    assert.equal(press("KeyV", "v", "ctrlKey", "altKey"), undefined);
  });
  withUA(MAC, () => {
    assert.equal(press("KeyV", "v", "metaKey"), "event");
    assert.equal(press("KeyV", "v", "ctrlKey"), "read");
  });
});

test("trackpadCursor asks the host to composite the cursor on touchscreens and during touch trackpad use", () => {
  const prevMatchMedia = globalThis.matchMedia;
  const prevDocument = globalThis.document;
  try {
    Object.assign(globalThis, {
      matchMedia: (q: string) => ({ matches: q.includes("coarse") }),
      document: { pointerLockElement: null, exitPointerLock() {} },
    });
    const mod = { _pf_input: () => {} };
    const canvas = {
      width: 1920,
      height: 1080,
      clientHeight: 1080,
      focus() {},
      setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
    } as unknown as HTMLCanvasElement;
    const pipe = new InputPipe(mod as never, canvas, {
      streamWidth: 1920,
      streamHeight: 1080,
      pointer: "absolute",
      deadzone: 0.05,
      touchMode: "trackpad",
    });
    const sendPointer = (e: Partial<PointerEvent>, phase: "down" | "move" | "up") =>
      (pipe as unknown as { pointer(ev: PointerEvent, p: "down" | "move" | "up"): void }).pointer(
        { clientX: 10, clientY: 10, buttons: 0, pointerId: 1, timeStamp: 10, preventDefault() {}, ...e } as unknown as PointerEvent,
        phase,
      );

    assert.equal(pipe.trackpadCursor, true, "coarse touchscreen starts in host-cursor mode");

    pipe.tune({ touchMode: "direct" });
    assert.equal(pipe.trackpadCursor, false);
    pipe.tune({ touchMode: "trackpad" });
    assert.equal(pipe.trackpadCursor, true);

    sendPointer({ pointerType: "mouse" }, "move");
    assert.equal(pipe.trackpadCursor, false, "mouse move switches back to local CSS cursor");
    sendPointer({ pointerType: "touch" }, "down");
    assert.equal(pipe.trackpadCursor, true, "touch switches back to host-composited cursor");
    pipe.detach();
  } finally {
    Object.assign(globalThis, { matchMedia: prevMatchMedia, document: prevDocument });
  }
});
