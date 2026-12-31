// `@punktfunk/stream` — the punktfunk browser engine, as a library.
//
// `Engine.create({ videoCanvas })` loads the wasm module and hands back a state machine: reach a
// host, check it, pair, authenticate, stream. Its `EngineState` carries facts, never wording, so
// any interface can sit on it — the web shell and the gamepad console in `apps/web` are two.
// `Host` is the management API through `@punktfunk/host`, reachable from the `ready` state.

export {
  Engine,
  type EngineOptions,
  type PathReport,
  type PathWhy,
  type EngineState,
  type HostTarget,
  pageShortcuts,
  type SessionStats,
  SHORTCUT_ACTIONS,
  type StreamOptions,
  type TunableOptions,
} from "./engine.ts";
export { type Action, type Binding, chord, type Conflict, type Group, MODIFIERS, type Press, type Row, Shortcuts, type Trigger } from "./shortcuts.ts";
export { DEFAULTS, HUD_CORNERS, type HudCorner, settings, STATS_SCALES, type Settings, type StatsTier } from "./settings.ts";
export {
  decodeStatsPanel,
  type HudLine,
  type PanelChart,
  type PanelRow,
  type PanelSection,
  type SeriesKey,
  type StatsChip,
  type StatsGrid,
  type StatsPanel,
} from "./stats-panel.ts";
export { ASPECTS, aspectOf, customSize, nearest } from "./resolutions.ts";
export { letterboxScale, syntheticDisplayMm } from "./display-size.ts";
export type { AudioSnapshot, AudioState } from "./audio.ts";
export { type Catalog, Host, type HostAction, type HostInfo, type HostStatus, type LibraryEntry, type ListedProfile, statusOf, VersionSkew } from "./host.ts";
export { passwordProblem, pinDigits, type UnlockForm, unlockForm, type UnlockNeed, unlockNeed } from "./unlock.ts";
export { hideNotice, hideOffer, type HideOutcome } from "./hide.ts";
export { refetcher, watchLibrary, type WatchIo } from "./library-watch.ts";
export {
  initials,
  pickerDecision,
  pickOf,
  type ProfileDecision,
  profileNote,
  type ProfilePick,
  type ProfileRow,
  SEAT_POLL_MS,
  type SeatGate,
  seatGate,
  seatUse,
  wakeFailed,
  wakingLine,
} from "./profiles.ts";
export { type GameEnd, gameEndNotice, gameEndOf, gameGone } from "./game-end.ts";
export { type DisplayTarget, type ScreenPick, type ScreenRow, screenCard, screenNote, screenRows, type ScreenTargets } from "./screens.ts";
export { tileMeta } from "./tile-meta.ts";
export { clipboardUsable } from "./clipboard.ts";
export { captureLog, pageLog } from "./logs.ts";
export {
  CONSOLE_PUSH,
  CONSOLE_STATE,
  type ConsoleAction,
  type ConsoleCmd,
  type ConsoleEvent,
  type ConsoleFeel,
  type ConsoleGame,
  type ConsoleHostRow,
  type ConsoleReq,
  NO_REQ,
  reqOf,
} from "./console-bridge.ts";
export { bootstrap, bootstrapUrl, hosts, originOf, reach, reachTarget, type Bootstrap, type KnownHost, type Plane, type Reach } from "./pf-connect.ts";
export { deviceName, exitApp, packaged, remoteKey, tizen, tizenInfo } from "./platform.ts";
export { tunnelFetch, type TunnelFetch } from "./tunnel.ts";
export { onPass, serverFetch } from "./pass.ts";
export { type HostWords, setWords, type Words } from "./words.ts";
export { FeelPlayer, padButtons, padKind, shortcutKey, tvBack } from "./input.ts";
export { type LinkError, linkFor, type PageLink, parseLink } from "./links.ts";
export type { VideoPlane, UploadStats } from "./video-surface.ts";
export {
  charToVk,
  DEFAULT_PAD_CONFIG,
  PAD_CONSTANTS,
  PAD_LAYOUTS,
  type PadConfig,
  type PadControl,
  type PadControlKind,
  type PadDisc,
  type PadLayoutPreset,
  type PadRect,
  type PadTweak,
  parsePadConfig,
  serializePadConfig,
  TOUCH_MODES,
  type TouchMode,
  TouchTrackpad,
  TRACKPAD_TUNING,
  type TrackpadSink,
  type TrackpadTuning,
  unpackStick,
  type VirtualPadState,
  ZERO_PAD_STATE,
} from "./virtual-pad.ts";
