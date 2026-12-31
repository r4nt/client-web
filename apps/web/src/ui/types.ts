// What a user interface for this client has to be able to draw, and what it may ask for back.
//
// There are two of them and that is the point. `shell.tsx` is the web-native one — DOM, pointer,
// touch, a text field for the address — and `console.ts` is `pf-console-ui`, the same gamepad
// shell every other punktfunk client draws, on a canvas. They render the same `Screen` values and
// emit the same `Actions`, so `app.ts` holds the entire state machine and neither UI holds any.
//
// The split is what makes a second interface cheap rather than a fork: nothing about pairing,
// trust or the session lives in a renderer.

import type {
  AudioSnapshot,
  HudCorner,
  KnownHost,
  LibraryEntry,
  PadConfig,
  PadControl,
  Reach,
  ScreenPick,
  ScreenTargets,
  Settings,
  StatsPanel,
  TouchMode,
  UnlockForm,
  VirtualPadState,
} from "@punktfunk/stream";

/** Everything worth showing about a live session. */
export interface SessionStats {
  origin: string;
  width: number;
  height: number;
  /** Frames the decoder produced in the last second. */
  fps: number;
  /** Access units the wasm side delivered, since the session opened. */
  accessUnits: number;
  decoded: number;
  dropped: number;
  /** The connection dot: the wire's loss, repairs and round trip. */
  quality: "starting" | "good" | "fair" | "poor";
  /** Average milliseconds uploading a frame to the video plane. */
  uploadMs: number;
  backend: "webgpu" | "webgl2" | null;
  /** Is the pointer locked to the video canvas? Only ever true in `capture` mode. */
  pointerCaptured: boolean;
  /** What the audio pipe last reported — underruns and losses are the half of "is this
   *  connection healthy" the video counters cannot see. */
  audio: AudioSnapshot;
  /** The stats overlay; `null` while the tier is off and until the first second closes. */
  hud: StatsPanel | null;
  /** The host's sentence for a launch that did not give the player their game, while it shows. */
  launchNotice?: string;
  /** This device's access when it is limited or ends. */
  access?: string;
  /** A change to that access, or the warning before it ends, while it shows. */
  accessNotice?: string;
  /** The microphone going up to the host. */
  mic?: "off" | "starting" | "on" | "denied" | "unsupported";
}

/**
 * A host on the home screen. `KnownHost` is what the browser stored; `reach` is what a probe
 * found just now, and is absent until one has answered.
 *
 * Reachability is deliberately per-card and late rather than gating the screen: the grid should
 * be on screen and clickable before any host has been asked whether it is awake.
 */
export interface HostCard extends KnownHost {
  origin: string;
  reach?: Reach;
  /** Where the page's server takes a wake request for this host; absent when it cannot wake it. */
  wake?: string;
  /** A wake went out and the host has not answered yet. */
  waking?: boolean;
  /** The host's screens for this device, read this visit: the card's Screen section. */
  screens?: ScreenTargets;
  /** The title this device left running there: the card's Resume. */
  resume?: LibraryEntry;
}

/** One card on the profile picker: its picture, else initials on the profile's accent, and what
 *  its seat is doing when that matters to the pick. */
export interface ProfileCard {
  id: string;
  name: string;
  initials: string;
  /** Something an `<img>` can show. */
  picture?: string;
  /** `#RRGGBB`; the brand's when absent. */
  accent?: string;
  note?: string;
  /** When the seat last saw input, under `note`. */
  lastUsed?: string;
}

/**
 * Where the client is. One of these at a time, and `app.ts` is the only thing that decides.
 *
 * `busy` exists so a renderer can disable its own controls without tracking a second flag: every
 * screen that can be waited on carries it.
 */
export type Screen = ScreenBody & {
  /** The sidebar entry to mark. A flow on the way to a host marks the tab it started from. */
  tab?: Tab;
};

type ScreenBody =
  /** The way in. Known hosts as cards, and a field for one this browser has not seen —
   *  `adding` is what puts that field in front, and is forced on when there are no cards. */
  | { kind: "home"; hosts: HostCard[]; adding: boolean; error?: string; busy?: boolean }
  /** `again`: this host was just sent here, so accepting its certificate did not help. */
  | { kind: "accept"; origin: string; url: string; again?: boolean }
  /** One spinner screen for the waits, told apart by `phase` so the wording can differ without
   *  the renderer owning near-identical screens. `opening`: the host took a profile's unlock
   *  and starts its desktop, on the host called `host`. `reconnecting`: the stream's link was
   *  lost and the engine dials it again. */
  | { kind: "connecting"; origin: string; phase: "reaching" | "connecting" | "starting" | "opening" | "reconnecting"; host?: string }
  /**
   * The PIN ceremony. `mode` is why we are here, and it changes the wording rather than the
   * screen: `first` is a browser that has never paired, `again` is a host that has forgotten
   * this one — which is a different sentence and the same box. `pinOnly`: a host added by its
   * address, which is offered no request for access.
   */
  | { kind: "pair"; origin: string; mode: "first" | "again"; error?: string; busy?: boolean; pinOnly?: boolean }
  /** A request for access, held by the host until someone approves `name` in its console, which
   *  shows `code` beside it. */
  | { kind: "waiting"; origin: string; name: string; code?: string }
  /** Who plays on a box with profiles. `saved` is the pick this browser keeps, which leads;
   *  `gone` names one the box no longer lists. No cards: the box has none, or `error` says why. */
  | { kind: "profiles"; origin: string; host: string; cards: ProfileCard[]; saved?: string; gone?: string; error?: string; tools?: HostTools }
  /** "Play on this device instead?", before the picked profile is woken or dialed. */
  | { kind: "takeover"; origin: string; body: string }
  /** A profile's seat coming up; the stream dials once it is. */
  | { kind: "seat"; origin: string; title: string; detail?: string }
  /** Profile `name` on `host` opens with its PIN or its account password (`form`), asked
   *  before the dial. `error` is the host's sentence for one it refused. */
  | { kind: "unlock"; origin: string; host: string; name: string; form: UnlockForm; error?: string }
  /**
   * The host answered, but it is not the host that was paired with. Its own screen, not an
   * error card: this is either a machine that was reinstalled or someone standing in the way of
   * it, and the two need different things from the person reading it.
   */
  | { kind: "trust"; origin: string; reason: string }
  | {
      kind: "library";
      /** The shelf: whose titles these are. `null` until some host is paired. */
      origin: string | null;
      /** Every paired host — the shelf switcher, and the Desktops row. */
      shelves: HostCard[];
      /** The host's name as the rest of the page shows it. */
      host?: string;
      /** Not connected to the shelf's host: its titles are the last ones read, and the host
       *  sheet and the running title wait for a connection. */
      offline?: boolean;
      entries: LibraryEntry[];
      /** Object URLs by entry id, filled in as art arrives. */
      art: Map<string, string>;
      /** What the host is running right now, when something is. */
      running?: string;
      /** The host sheet, while it is open: the actions this device may run, and the send-log line. */
      tools?: HostTools;
      /** The title this device left running: streaming it goes back into the game. */
      resume?: LibraryEntry;
      /** The running title is this device's launch, so it may end it. */
      endable?: boolean;
      /** What the host said when End game last ran. */
      notice?: string;
      error?: string;
      busy?: boolean;
      /** The shelf is profile `name`'s and this device may hide titles for it: each offers it. */
      hide?: { name: string };
      /** What that profile hides, while its sheet is open. `entries` arrive once read; `failed`
       *  when they could not be. */
      hidden?: { name: string; entries?: LibraryEntry[]; failed?: boolean };
    }
  /** `menu`: the quick menu is open over the picture. `endGame`: the title this device launched
   *  that the stream plays, which End game ends. `notice`: what the host said when it refused.
   *  `corner` and `scale` place and size the statistics; `exitHint` says how to leave, for the
   *  first seconds of a stream. `menuHint` is the menu's own line: how to open it again. */
  | {
      kind: "streaming";
      stats: SessionStats;
      diagnostics: boolean;
      menu: boolean;
      corner: HudCorner;
      scale: number;
      exitHint?: string;
      menuHint?: string;
      endGame?: string;
      notice?: string;
      virtualPadOn?: boolean;
      virtualPadConfig?: PadConfig;
      padEditorOpen?: boolean;
      softKeyboardOpen?: boolean;
      touchMode?: TouchMode;
    }
  /**
   * The settings sheet. It renders over whatever screen was showing — including a live one —
   * so it carries no route of its own; `openSettings(false)` puts the previous screen back.
   */
  | { kind: "settings"; values: Settings; streaming: boolean; padEditorOpen?: boolean; virtualPadConfig?: PadConfig }
  /** A connect link, waiting for a yes: any site can build one, so none connects by itself. */
  | { kind: "link"; name: string; address: string; launch?: string }
  /** The gamepad console draws this one; the web shell stays out of its way. */
  | { kind: "console" }
  /** `retry` marks an error worth trying again from, which most network ones are. `text` is empty
   *  after a stream that ended with nothing wrong: `head` says how. */
  | { kind: "error"; head: string; text: string; retry?: boolean };

/** The sidebar's destinations. Flows on the way to a host (pairing, trust, errors) sit under
 *  Hosts; the stream has no frame at all. */
export type Tab = "hosts" | "library" | "settings";

/** Which sidebar entry a screen belongs to: the one it names, else its own. */
export function tabOf(screen: Screen): Tab {
  if (screen.tab) return screen.tab;
  if (screen.kind === "library") return "library";
  if (screen.kind === "settings") return "settings";
  return "hosts";
}

/** The host sheet: power actions as this device sees them, and what the last step said. */
export interface HostTools {
  actions: Array<{ id: string; title: string; danger: boolean; enabled: boolean; reason?: string }>;
  busy: boolean;
  note?: string;
}

/** What a renderer may ask the client to do. Nothing here returns a result: the answer arrives
 *  as the next `render`, which is what keeps a renderer stateless. */
export interface Actions {
  /** Reach a host — typed or known — and open its library, pairing on the way if it must. */
  connect(address: string): void;
  /** Stream a known host's desktop: a host card's click, as on every other client. */
  streamDesktop(origin: string): void;
  /** Back into the title this device left running on a host. */
  resume(origin: string, entry: LibraryEntry): void;
  /** Show a paired host's library. */
  browse(origin: string): void;
  pair(pin: string): void;
  /** Ask for access instead of typing a PIN; approval starts the desktop stream. */
  requestAccess(): void;
  /** Withdraw that request and go back to the pairing sheet. */
  cancelRequest(): void;
  /** Re-check a host after its certificate has been accepted. */
  retry(): void;
  back(): void;
  /** Stream a title from the open shelf, or its host's desktop. Connects first when the shelf's
   *  host is not connected. `profile` is a pick the console already made; without it the box's
   *  profiles are asked first. `takeOver` is the console's yes to "Play on this device
   *  instead?". */
  play(entry?: LibraryEntry, profile?: string, takeOver?: boolean): void;
  /** The picker's answer: play as profile `id`. */
  pickProfile(id: string): void;
  /** The yes to "Play on this device instead?". `back` is the no. */
  takeOver(): void;
  /** The unlock prompt's answer: dial with `secret`, a PIN's digits or a password, and ask the
   *  host to keep this device signed in when `stay`. */
  unlock(secret: string, stay: boolean): void;
  /** Hide (`hidden`) or show a title for the profile its shelf plays as, or for `as` when the
   *  caller names it. The shelf follows a yes at once. Resolves to whether the host took it
   *  and the line to say. */
  setHidden(entry: LibraryEntry, hidden: boolean, as?: { id: string; name: string }): Promise<{ done: boolean; notice: string }>;
  /** Open what the shelf's profile hides, read afresh, or close it. */
  openHidden(on: boolean): void;
  /** Ask again who plays on a host: its card's Switch profile. */
  switchProfile(origin: string): void;
  forget(origin: string): void;
  /** Answer the link on screen: connect as it asks, or drop it. */
  followLink(yes: boolean): void;
  /** Put a link to this host, pinned to its fingerprint, on the clipboard. */
  copyLink(origin: string): void;
  /** The host sheet on the library or the profile picker: its power actions, and sending this
   *  page's log. */
  openTools(on: boolean): void;
  hostAction(id: string): void;
  /** End the title this device launched: the stream's, over a live picture, else the shelf's
   *  running one. Unsaved progress is lost, so the renderer asks first. */
  endGame(): void;
  sendLog(): void;
  /** Send a host the magic packet, through the page's server. `false` when none went out: the
   *  page has said why. */
  wake(origin: string): Promise<boolean>;
  /** Name a host something this browser will remember. An empty label drops the name. */
  rename(origin: string, label: string): void;
  /** Share the clipboard with a host from its next stream on, or stop. */
  setClipboard(origin: string, on: boolean): void;
  /** Write a Screen row's pick on the host. A refusal is said; the card reads its rows again. */
  setScreen(origin: string, pick: ScreenPick): void;
  /** Leave the stream for the page it started from. `quit` ends the title too; without it the
   *  game keeps running. */
  disconnect(quit?: boolean): void;
  openMenu(on: boolean): void;
  /** Fullscreen on or off. Only from a gesture: the browser refuses it otherwise. */
  fullscreen(): void;
  /** Step the statistics overlay: off, compact, normal, detailed. */
  cycleStats(): void;
  /** Turn the microphone on or off. From a gesture: the browser asks for permission. */
  toggleMic(): void;
  openSettings(on: boolean): void;
  /** A sidebar entry. Leaving a flow half-way through (pairing, a certificate) cancels it. */
  navigate(tab: Tab): void;
  setSettings(patch: Partial<Settings>): void;
  /** Take or release the pointer. Taking it needs a gesture, so this is only ever called from
   *  a click — the engine cannot arm pointer lock on its own. */
  toggleCapture(): void;
  /** Show the numbers behind the connection-quality dot. */
  showDiagnostics(on: boolean): void;
  /** Wear the gamepad console, or go back to this interface. The page reloads into it. */
  consoleMode(on: boolean): void;
  /** Show or hide the address field on the home screen. Pure presentation, but the home screen
   *  is rebuilt from `app.ts` on every state change, so the flag cannot live in the renderer. */
  setAdding(on: boolean): void;
  /** Toggle or set the on-screen virtual controller overlay during a stream. */
  toggleVirtualPad(on?: boolean): void;
  /** Open or close the interactive virtual controller layout editor. */
  openPadEditor(on: boolean): void;
  /** Persist an updated `PadConfig` (presets, scale, opacity, wide/narrow control tweaks). */
  savePadConfig(cfg: PadConfig): void;
  /** Show or hide the mobile soft-keyboard dock and quick-key bar. */
  toggleSoftKeyboard(on?: boolean): void;
  /** Switch touch input between relative `trackpad` mode and `direct` touch passthrough. */
  toggleTouchMode(): void;
  /** Send committed text (soft keyboard / IME) to the host. */
  sendText(text: string): void;
  /** Tap a virtual key on the host (e.g. Esc, Tab, Backspace, Enter, arrows, F1–F12). */
  sendKeyTap(vk: number, shift?: boolean): void;
  /** Press or release a modifier key edge on the host. */
  sendKeyEdge(vk: number, down: boolean): void;
  /** Compute laid-out virtual pad controls from Rust (`pf_client_core::virtual_pad`). */
  vpadLayout(cfg: PadConfig, width: number, height: number): PadControl[];
  /** Evaluate 8-way D-pad bits in Rust. */
  vpadDpad(dx: number, dy: number, dead: number): number;
  /** Evaluate stick `(x, y)` wire pair (`-32767..32767`, `+y` up) in Rust. */
  vpadStick(dx: number, dy: number, radius: number, dead: number): [number, number];
  /** Evaluate trigger pull (`0..255`) in Rust. */
  vpadTrigger(y: number, h: number): number;
  /** Attach the virtual Xbox 360 pad on the lowest free wire slot. */
  vpadAttach(): boolean;
  /** Push full virtual pad state to the host. */
  vpadUpdate(state: VirtualPadState): void;
  /** Flush and remove the virtual pad from the host. */
  vpadDetach(): void;
}

export interface Ui {
  /** Called once, before the first `render`. */
  mount(actions: Actions): void;
  render(screen: Screen): void;
  /** A line for a moment, about something that left no trace on any screen — a link put on the
   *  clipboard. Not a `Screen`: nothing about where the client is has changed. `action` is one
   *  button on it, such as Undo. */
  notify(text: string, tone?: "error", action?: { label: string; run: () => void }): void;
  destroy(): void;
}
