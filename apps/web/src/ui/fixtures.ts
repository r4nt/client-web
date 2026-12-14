// Every `Screen` the shell can draw, as values, without a host.
//
// Shared by the Storybook stories and the `_screens.html` harness. Half of these are states a
// live session reaches only by misbehaving, and `trust` needs a second machine answering at the
// same address, so a fixture is the only way to look at them on demand.

import { DEFAULTS, type LibraryEntry } from "@punktfunk/stream";
import { m } from "../paraglide/messages.js";
import type { HostCard, Screen } from "./types.ts";

/** A poster, as a data URI. Real art is a fetch through the credential; the grid only needs
 *  something with the right aspect and enough colour to show the tile treatment. */
const cover = (hue: number): string =>
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400">
       <defs><linearGradient id="g" x1="0" y1="0" x2="0.6" y2="1">
         <stop offset="0" stop-color="hsl(${hue} 60% 42%)"/>
         <stop offset="1" stop-color="hsl(${hue + 40} 55% 16%)"/>
       </linearGradient></defs>
       <rect width="300" height="400" fill="url(#g)"/>
     </svg>`,
  );

const entry = (id: string, title: string): LibraryEntry =>
  ({ id, title, store: "steam", art: {} }) as LibraryEntry;

const TITLES = [
  "Hollow Knight", "Hades", "Celeste", "Disco Elysium", "Outer Wilds", "Return of the Obra Dinn",
  "Factorio", "Slay the Spire", "Tunic", "Inscryption", "Cocoon", "Pentiment",
];

const entries = [
  ...TITLES.map((t, i) => entry(`steam:${100 + i}`, t)),
  { ...entry("custom:mkwii", "Mario Kart Wii"), store: "custom", platform: "Wii" },
  { ...entry("steam:bigpicture", "Steam Big Picture"), role: "launcher" },
] as LibraryEntry[];
const art = new Map(entries.map((e, i) => [e.id, cover(i * 31)] as const));

const stats = {
  origin: "https://192.168.1.25:47990",
  width: 2560, height: 1440, fps: 60, accessUnits: 18_432,
  decoded: 18_400, dropped: 12, quality: "good" as const, uploadMs: 0.8, backend: "webgpu" as const,
  pointerCaptured: false,
  audio: { state: "playing" as const, frames: 91_204, lost: 3, errors: 0, underruns: 1 },
  hud: [
    { role: "primary" as const, text: "2560×1440@60 · H.264 · WebCodecs" },
    { role: "detail" as const, text: "received 60 fps · decoded 60 · presented 60 · 18.2 Mb/s" },
    { role: "detail" as const, text: "host 3.4 ms · decode 2.0 ms · display 5.1 ms (avg)" },
    { role: "detail" as const, text: "lost 0.1% · skipped 0.3%" },
  ],
};

const hosts: HostCard[] = [
  {
    origin: "https://192.168.1.25:47990",
    name: "living-room-pc",
    fingerprint: "ab",
    seen: Date.now() - 4 * 60_000,
    reach: "ok",
    screens: { yours: { monitor: "HDMI-A-1" }, targets: [{ id: "own", label: "Own screen" }, { id: "HDMI-A-1", label: "LG TV" }] },
  },
  { origin: "https://192.168.1.31:47990", name: "deck", fingerprint: "cd", seen: Date.now() - 26 * 3600_000, reach: "unreachable", wake: "wake/deck" },
  { origin: "https://192.168.1.44:47990", name: "studio", seen: Date.now() - 3 * 60_000, reach: "ok" },
  { origin: "https://10.0.0.9:47990", seen: Date.now() - 9 * 24 * 3600_000, reach: "blocked" },
];
const shelves = hosts.filter((h) => h.fingerprint);
const origin = "https://192.168.1.25:47990";
/** Kid's shelf: the box's, less what Kid hides. */
const kids = entries.filter((_, i) => ![1, 3, 9].includes(i));
const kidsHidden = [entries[1]!, entries[3]!, entries[9]!];
const kidsShelf = { kind: "library", origin, shelves, host: "living-room-pc", entries: kids, art, hide: { name: "Kid" } } as const;
/** The statistics where a fresh browser puts them. */
const overlay = { corner: "topTrailing", scale: 1 } as const;

export const SCREENS = {
  "home": { kind: "home", adding: false, hosts },
  "home-add": { kind: "home", adding: true, hosts },
  "home-first-run": { kind: "home", hosts: [], adding: true },
  "home-error": { kind: "home", hosts: [], adding: true, error: `"nope" is not an address — try something like 192.168.1.25` },
  "connecting": { kind: "connecting", origin: "https://192.168.1.25:47990", phase: "reaching" },
  "starting": { kind: "connecting", origin: "https://192.168.1.25:47990", phase: "starting" },
  "reconnecting": { kind: "connecting", origin: "https://192.168.1.25:47990", phase: "reconnecting" },
  "accept": { kind: "accept", origin: "https://192.168.1.25:47990", url: "https://192.168.1.25:47990/api/v1/health" },
  "pair": { kind: "pair", origin: "https://192.168.1.25:47990", mode: "first" },
  "pair-again": { kind: "pair", origin: "https://192.168.1.25:47990", mode: "again" },
  "pair-refused": { kind: "pair", origin: "https://192.168.1.25:47990", mode: "first", error: "That PIN was refused." },
  "waiting": { kind: "waiting", origin: "https://192.168.1.25:47990", name: "Safari on Mac", code: "4F2A 91C3 07BE D512" },
  "profiles": {
    kind: "profiles",
    origin: "https://192.168.1.25:47990",
    host: "Living room",
    saved: "b2",
    cards: [
      { id: "a1", name: "Mia", initials: "M", accent: "#e0457b" },
      { id: "b2", name: "Kid", initials: "K", accent: "#3a8dde", note: "Getting ready…" },
      { id: "c3", name: "Guest", initials: "G", note: "In use by Pixel 9" },
    ],
  },
  "profiles-gone": { kind: "profiles", origin: "https://192.168.1.25:47990", host: "Living room", gone: "Old desk", cards: [{ id: "a1", name: "Mia", initials: "M", accent: "#e0457b" }] },
  "seat": { kind: "seat", origin: "https://192.168.1.25:47990", title: "Getting Kid's desk ready…", detail: "Signing in…" },
  "unlock": { kind: "unlock", origin, host: "Living room", name: "Kid", form: "pin" },
  "unlock-refused": { kind: "unlock", origin, host: "Living room", name: "Kid", form: "pin", error: "That isn't this profile's PIN." },
  "unlock-wait": { kind: "unlock", origin, host: "Living room", name: "Kid", form: "pin", error: "Too many wrong PINs. Try again in 3 minutes." },
  "unlock-password": { kind: "unlock", origin, host: "Living room", name: "Mia", form: "password" },
  "unlock-at-desk": {
    kind: "unlock",
    origin,
    host: "Living room",
    name: "Mia",
    form: "password",
    error: "mia is signed in at the host itself. Try again once they have signed out.",
    atDesk: true,
  },
  "opening": { kind: "connecting", origin, phase: "opening", host: "Living room" },
  "link": { kind: "link", name: "Desk", address: "192.168.1.21", launch: "steam:570" },
  "trust": {
    kind: "trust",
    origin: "https://192.168.1.25:47990",
    reason: "this is not the host that was paired with",
  },
  "library": { kind: "library", origin, shelves, host: "living-room-pc", entries, art, running: "Hades", resume: entries[1]! },
  "library-profile": kidsShelf,
  "library-hidden": { ...kidsShelf, hidden: { name: "Kid", entries: kidsHidden } },
  "library-hidden-none": { ...kidsShelf, hidden: { name: "Kid", entries: [] } },
  "library-hidden-failed": { ...kidsShelf, hidden: { name: "Kid", failed: true } },
  "library-empty": { kind: "library", origin, shelves, host: "living-room-pc", entries: [], art: new Map() },
  "library-loading": { kind: "library", origin, shelves, host: "living-room-pc", entries: [], art: new Map(), busy: true },
  "library-offline": { kind: "library", origin, shelves, host: "living-room-pc", entries: [], art: new Map(), offline: true },
  "library-none": { kind: "library", origin: null, shelves: [], entries: [], art: new Map(), offline: true },
  "streaming": { kind: "streaming", stats, diagnostics: false, menu: false, ...overlay },
  "streaming-hint": { kind: "streaming", stats, diagnostics: false, menu: false, ...overlay, exitHint: "Ctrl+Alt+Shift+D to leave" },
  "streaming-diagnostics": { kind: "streaming", stats, diagnostics: true, menu: false, ...overlay },
  "streaming-menu": {
    kind: "streaming",
    stats,
    diagnostics: false,
    menu: true,
    ...overlay,
    menuHint: "Ctrl+Alt+Shift+O, or Select + A on a controller",
  },
  "streaming-captured": {
    kind: "streaming",
    stats: { ...stats, pointerCaptured: true },
    diagnostics: false,
    menu: false,
    ...overlay,
  },
  "settings": { kind: "settings", values: DEFAULTS, streaming: false },
  "settings-streaming": { kind: "settings", values: DEFAULTS, streaming: true },
  // The screen app.ts shows when a host does not answer.
  "error-occupied": {
    kind: "error",
    head: "Something went wrong",
    text: "Someone is already playing as that profile.",
    retry: true,
    takeOver: true,
  },
  "error": {
    kind: "error",
    head: m.browser_no_answer_title(),
    text: m.error_host_timeout(),
    retry: true,
  },
} satisfies Record<string, Screen>;

export type ScreenName = keyof typeof SCREENS;

export { noop } from "./shell.tsx";
