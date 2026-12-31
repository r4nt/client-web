// Where the page runs, when that changes what it does.
//
// Packaged and Tizen come from the runtime (`location`, `window.tizen`); Apple comes from the
// user agent, since a keyboard has no runtime object. None of it is a setting, and none of it can be.

/** Samsung's Tizen web runtime, the parts this client reads. Present only on the set. */
interface TizenGlobals {
  tizen?: {
    application?: { getCurrentApplication(): { exit(): void } };
    tvinputdevice?: { registerKey(name: string): void };
    systeminfo?: { getCapability(key: string): unknown };
  };
  webapis?: {
    productinfo?: {
      getModel?(): string;
      getRealModel?(): string;
      getFirmware?(): string;
      getVersion?(): string;
    };
  };
}

/** The page is a packaged app rather than one a server sent: `file://` on a TV, `app://`
 *  elsewhere. A packaged page cannot `fetch` a self-signed host and has no address bar. */
export function packaged(): boolean {
  if (typeof location === "undefined") return false;
  return location.protocol !== "http:" && location.protocol !== "https:";
}

/** Samsung's Tizen, by the object the runtime installs — never by the user agent. */
export function tizen(): boolean {
  return typeof window !== "undefined" && "tizen" in window;
}

/** An Apple platform (a Mac, an iPhone or an iPad), by the user agent. An iPad that asks for the
 *  desktop site says `Macintosh`. Read on every call. */
export function apple(): boolean {
  return typeof navigator !== "undefined" && /Macintosh|iPhone|iPad/.test(navigator.userAgent);
}

/** WebKit on an Apple platform: Safari on a Mac, and every browser on an iPhone or iPad. */
export function webkitOnApple(): boolean {
  return apple() && !/Chrome\/|Firefox\//.test(navigator.userAgent);
}

const globals = (): TizenGlobals => (typeof window === "undefined" ? {} : (window as unknown as TizenGlobals));

/** Something a Tizen call may throw on: a privilege the package lacks, an older set. The
 *  caller has a fallback either way. */
function tizenCall<T>(f: () => T | undefined): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/** The set's model as Samsung's product info gives it (`G95SC`), when the runtime offers it. */
export function tizenModel(): string | undefined {
  const info = globals().webapis?.productinfo;
  return tizenCall(() => info?.getRealModel?.() || info?.getModel?.()) || undefined;
}

/** What a log needs to know about the set: model, Tizen version, firmware, and the Chromium
 *  behind the runtime. One line; absent off Tizen. */
export function tizenInfo(): string | undefined {
  if (!tizen()) return undefined;
  const g = globals();
  const model = tizenModel() ?? "unknown model";
  const version = tizenCall(() =>
    String(g.tizen?.systeminfo?.getCapability("http://tizen.org/feature/platform.version") ?? ""),
  );
  const firmware = tizenCall(() => g.webapis?.productinfo?.getFirmware?.());
  const chromium = /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1];
  return [
    `Samsung ${model}`,
    version ? `Tizen ${version}` : "",
    firmware ? `firmware ${firmware}` : "",
    chromium ? `Chromium ${chromium}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** Close the app, where the runtime lets a page do that. On a TV Back at the root must exit.
 *  `false` where it cannot — a browser tab — so the caller leaves the page as it is. */
export function exitApp(): boolean {
  const app = tizenCall(() => globals().tizen?.application?.getCurrentApplication());
  if (!app) return false;
  tizenCall(() => app.exit());
  return true;
}

/** Ask the set for a remote key it keeps to itself until asked: a colour key, a digit. `false`
 *  off a set, or when the set refuses the name. */
export function remoteKey(name: string): boolean {
  const input = globals().tizen?.tvinputdevice;
  if (!input) return false;
  return tizenCall(() => (input.registerKey(name), true)) ?? false;
}

/**
 * The name this device pairs under: the browser and the machine it runs on, which is what tells
 * two devices apart in the host's list. An iPad asks for the desktop site and says `Macintosh`;
 * its touch points give it away. A Samsung set names itself by model.
 */
export function deviceName(): string {
  if (tizen()) {
    const model = tizenModel();
    return model ? `Samsung ${model}` : "Samsung TV";
  }
  const ua = navigator.userAgent;
  const browser = ua.includes("Firefox")
    ? "Firefox"
    : ua.includes("Edg/")
      ? "Edge"
      : ua.includes("Chrome")
        ? "Chrome"
        : "Safari";
  const os = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
    ? "iPad"
    : /iPhone/.test(ua)
      ? "iPhone"
      : /Android/.test(ua)
        ? "Android"
        : /CrOS/.test(ua)
          ? "ChromeOS"
          : /Mac/.test(ua)
            ? "Mac"
            : /Windows/.test(ua)
              ? "Windows"
              : /Linux/.test(ua)
                ? "Linux"
                : "";
  return os ? `${browser} on ${os}` : browser;
}

/** The charge of the device, as Chromium's `navigator.getBattery` keeps it up to date: `level` is
 *  0–1, and `levelchange` and `chargingchange` fire as it moves. */
export interface DeviceBattery extends EventTarget {
  readonly level: number;
  readonly charging: boolean;
}

/** This device's battery, or `null` where the browser has none to give. It never asks the person. */
export async function deviceBattery(): Promise<DeviceBattery | null> {
  const nav = globalThis.navigator as { getBattery?: () => Promise<DeviceBattery> } | undefined;
  return (await nav?.getBattery?.().catch(() => null)) ?? null;
}

/** Conservative fallback (µs) when `clockStepUs` cannot measure a step (e.g. a background tab
 *  whose timers fire once a second past the measurement deadline). Too large is the safe side:
 *  the host then trusts arrival gaps less instead of over-estimating the link. */
const COARSE_CLOCK_FALLBACK_US = 100_000;

/**
 * Smallest positive step of `performance.now()` in µs, sampled once at startup.
 *
 * Normal browsers step at 5–100 µs (Chromium) or 1000 µs (Firefox, Safari), which the fast spin
 * measures in a couple of milliseconds. Hardened profiles with reduced timer precision (such as
 * Firefox with custom `privacy.reduceTimerPrecision` / `reduceTimerPrecision.microseconds` > 1 ms)
 * step coarser; when the clock stays flat past the spin budget, this yields on a timer instead of
 * blocking the main thread, falling back to `COARSE_CLOCK_FALLBACK_US` if no step is observed.
 */
export async function clockStepUs(
  now: () => number = () => performance.now(),
  yieldTick: () => Promise<void> = () => new Promise((r) => setTimeout(r, 0)),
): Promise<number> {
  let minMs = Infinity;
  let prev = now();
  let seen = 0;
  const spinDeadline = prev + 4;
  for (let i = 0; i < 100_000 && seen < 4; i++) {
    const cur = now();
    if (cur > prev) {
      if (seen > 0) minMs = Math.min(minMs, cur - prev);
      prev = cur;
      seen++;
    }
    if (cur >= spinDeadline) break;
  }
  const asyncDeadline = prev + 250;
  let yields = 0;
  while (seen < 3 && yields < 100) {
    yields++;
    await yieldTick();
    const cur = now();
    if (cur > prev) {
      const d = cur - prev;
      if (seen > 0 && d <= 200) minMs = Math.min(minMs, d);
      prev = cur;
      seen++;
    }
    if (cur >= asyncDeadline) break;
  }
  return Number.isFinite(minMs) ? Math.round(minMs * 1000) : COARSE_CLOCK_FALLBACK_US;
}
